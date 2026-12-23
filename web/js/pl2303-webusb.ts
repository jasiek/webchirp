// Prolific PL2303 USB-UART driver implemented over WebUSB, implementing the
// same serial transport contract (web/js/serial-transport.ts) as the FTDI
// driver, so the serial bridge can use either interchangeably.
//
// Protocol references: the Linux kernel driver (drivers/usb/serial/pl2303.c)
// and usb-serial-for-android's ProlificSerialDriver, cross-checked against the
// MIT-licensed WebUSB ports descended from andreasgal/usbserial
// (tidepool-org/pl2303, Folleon/pl2303-webusb, emcee5601/pl2303). Note two
// deliberate divergences from those ports, matching the kernel instead:
// vendor writes use bmRequestType vendor|device (not class), and vendor reads
// use bRequest 0x01 on non-HXN chips (0x81 is HXN-only).
import {
  WEBUSB_FRAMING_CHIP_CAPABILITIES,
  WebUsbTransport,
  resolveChipFraming,
  writeBulkOut,
} from "./webusb-transport.ts";
import type { ChipFraming, WebUsbTransportOptions } from "./webusb-transport.ts";
import type {
  SerialOpenOptions,
  SerialSignals,
  SerialTransport,
  SerialTransportCapabilities,
} from "./serial-transport.ts";

export const PROLIFIC_VENDOR_ID = 0x067b;

// Chip generations. Newer "HXN" silicon (PL2303GC/GB/GT/GL/GE/GS, ~2018+)
// uses a different vendor-request register map and must skip the legacy
// startup sequence entirely.
export const PL2303_TYPE_01 = "01"; // original PL2303 (type 0/1)
export const PL2303_TYPE_HX = "HX"; // HX/HXA/HXD/EA/RA/SA/TA-era classic
export const PL2303_TYPE_T = "T"; // TA/TB
export const PL2303_TYPE_HXN = "HXN"; // GC/GB/GT/GL/GE/GS

// How many single-packet bulk IN transfers to keep queued at once.
//
// With one transfer in flight the host has no IN request outstanding between
// one completing and the next being issued, and the chip's RX FIFO overruns in
// that gap — silently, with status "ok" and no error at any layer. This chip's
// 64-byte endpoint gives twice the slack of the CH340's 32-byte one, so it only
// shows up on sustained transfers: measured on a Pixel 10 (Chrome 151) against
// a PL2303HX, the loopback suite's 16 KB echo at 115200 lost bytes on 3 of 10
// runs with a single transfer outstanding, and on none once queued.
//
// Linux never had the problem: pl2303 sets no bulk_in_size and no read
// callback, so it inherits read_urbs[2] (include/linux/usb/serial.h) — both
// submitted at open and each resubmitted from its own completion callback.
// Depth 2 suffices when the resubmit runs in interrupt context; a JS resubmit
// crosses Chrome's IPC boundary and the event loop, hence the deeper queue.
const READ_PIPELINE_DEPTH = 16;

// Legacy (non-HXN) vendor requests.
const VENDOR_READ_REQUEST = 0x01;
const VENDOR_WRITE_REQUEST = 0x01;
// HXN vendor requests.
const VENDOR_READ_HXN_REQUEST = 0x81;
const VENDOR_WRITE_HXN_REQUEST = 0x80;
const RESET_HXN_REQUEST = 0x07;
const RESET_HXN_RX_PIPE = 0x01;
const RESET_HXN_TX_PIPE = 0x02;
const FLOWCONTROL_HXN_REGISTER = 0x0a;
const FLOWCONTROL_HXN_NONE = 0xff;

// Input control line registers, read with the chip's own vendor read request,
// from usb-serial-for-android's ProlificSerialDriver (GET_CONTROL_REQUEST and
// GET_CONTROL_HXN_REQUEST). The lines are active low, and the two register
// maps place them differently. The kernel has no poll for these: it caches
// the UART state notifications from the interrupt endpoint instead.
const GET_CONTROL_REGISTER = 0x87;
const GET_CONTROL_HXN_REGISTER = 0x80;
const GET_CONTROL_LINES = { cts: 0x08, dsr: 0x04, dcd: 0x02, ri: 0x01 };
const GET_CONTROL_HXN_LINES = { cts: 0x08, dsr: 0x20, dcd: 0x40, ri: 0x80 };

// CDC-style class requests on the interface (shared by all chip types).
const GET_LINE_REQUEST = 0x21;
const SET_LINE_REQUEST = 0x20;
const SET_CONTROL_REQUEST = 0x22;
const CONTROL_DTR = 0x01;
const CONTROL_RTS = 0x02;

// Baud rates the chips accept directly in the line-coding request.
const SUPPORTED_BAUD_RATES = [
  75, 150, 300, 600, 1200, 1800, 2400, 3600,
  4800, 7200, 9600, 14400, 19200, 28800, 38400,
  57600, 115200, 230400, 460800, 614400,
  921600, 1228800, 2457600, 3000000, 6000000,
];

// The 7-byte CDC-style line coding block for a rate and frame, laid out as the
// kernel's pl2303_set_termios() writes it: LE32 baud, then stop bits (0 = 1,
// 2 = 2), parity (0 none, 1 odd, 2 even) and the data bit count.
export function pl2303LineCoding(baudRate: number, { dataBits, parity, stopBits }: ChipFraming): DataView<ArrayBuffer> {
  const coding = new DataView(new ArrayBuffer(7));
  coding.setUint32(0, pickPl2303BaudRate(baudRate), true);
  coding.setUint8(4, stopBits === 2 ? 2 : 0);
  coding.setUint8(5, parity === "odd" ? 1 : parity === "even" ? 2 : 0);
  coding.setUint8(6, dataBits);
  return coding;
}

export function isProlificDevice(device: Partial<USBDevice> | null | undefined): boolean {
  return !!device && Number(device.vendorId) === PROLIFIC_VENDOR_ID;
}

// Nearest directly-supported baud rate (all common radio bauds are exact).
export function pickPl2303BaudRate(baudRate: number): number {
  const baud = Number(baudRate);
  if (!Number.isFinite(baud) || baud <= 0) {
    throw new Error(`Invalid PL2303 baud rate: ${baudRate}`);
  }
  return SUPPORTED_BAUD_RATES.reduce((best, candidate) =>
    Math.abs(candidate - baud) < Math.abs(best - baud) ? candidate : best,
  );
}

// Chip-generation detection ladder, following usb-serial-for-android's
// ProlificSerialDriver.setDeviceType() and the kernel's pl2303_detect_type().
// `hxStatus` is the result of probing the legacy vendor-read register 0x8080
// (HXN chips reject that request). On USB 2.0, bcdDevice 3.00 is TA or GT and
// 5.00 is TB or GE, so there only the probe tells legacy from HXN.
export function detectPl2303Type({ deviceClass, maxPacketSize0, usbVersion, deviceVersion, hxStatus }: {
  deviceClass?: number;
  maxPacketSize0?: number;
  usbVersion?: number;
  deviceVersion?: number;
  /** Whether the legacy vendor read of 0x8080 succeeded. */
  hxStatus?: unknown;
}): string {
  if (Number(deviceClass) === 0x02 || Number(maxPacketSize0) !== 64) {
    return PL2303_TYPE_01;
  }
  if (Number(usbVersion) === 0x200 && !hxStatus) {
    return PL2303_TYPE_HXN;
  }
  if (Number(deviceVersion) === 0x300 && Number(usbVersion) === 0x200) {
    return PL2303_TYPE_T; // TA
  }
  if (Number(deviceVersion) === 0x500) {
    return PL2303_TYPE_T; // TB
  }
  return PL2303_TYPE_HX;
}

export class Pl2303SerialPort extends WebUsbTransport implements SerialTransport {
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  chipType: string;
  _interfaceNumber: number;
  _inEndpoint: number;
  _outEndpoint: number;
  _inPacketSize: number;
  _controlLines: number;
  _closed: boolean;

  // options.usb is the WebUSB loss-event source (navigator.usb by default).
  constructor(device: USBDevice, options: WebUsbTransportOptions = {}) {
    super(device, options);
    this.readable = null;
    this.writable = null;
    this.chipType = PL2303_TYPE_HX;
    this._interfaceNumber = 0;
    this._inEndpoint = 0;
    this._outEndpoint = 0;
    this._inPacketSize = 64;
    this._controlLines = 0;
    this._closed = false;
  }

  // Bulk IN endpoint size, so a caller can size payloads around the boundary
  // that matters. The constructor default is the family's usual value; open()
  // replaces it with what the descriptor actually reports.
  get packetSize() {
    return this._inPacketSize;
  }

  // open() programs dataBits/stopBits/parity in the line coding block, on
  // every chip generation, so a framing change is a reopen like a rate change.
  override get capabilities(): Readonly<SerialTransportCapabilities> {
    return WEBUSB_FRAMING_CHIP_CAPABILITIES;
  }

  _isHxn() {
    return this.chipType === PL2303_TYPE_HXN;
  }

  async _vendorRead(value: number, index: number): Promise<USBInTransferResult> {
    const result = await this.device.controlTransferIn({
      requestType: "vendor",
      recipient: "device",
      request: this._isHxn() ? VENDOR_READ_HXN_REQUEST : VENDOR_READ_REQUEST,
      value,
      index,
    }, 1);
    if (result && result.status && result.status !== "ok") {
      throw new Error(`PL2303 vendor read failed (value 0x${value.toString(16)}): ${result.status}`);
    }
    return result;
  }

  async _vendorWrite(value: number, index: number): Promise<void> {
    const result = await this.device.controlTransferOut({
      requestType: "vendor",
      recipient: "device",
      request: this._isHxn() ? VENDOR_WRITE_HXN_REQUEST : VENDOR_WRITE_REQUEST,
      value,
      index,
    });
    if (result && result.status && result.status !== "ok") {
      throw new Error(`PL2303 vendor write failed (value 0x${value.toString(16)}): ${result.status}`);
    }
  }

  async _classInterfaceOut(request: number, value: number, data?: BufferSource): Promise<void> {
    const result = await this.device.controlTransferOut({
      requestType: "class",
      recipient: "interface",
      request,
      value,
      index: this._interfaceNumber,
    }, data);
    if (result && result.status && result.status !== "ok") {
      throw new Error(`PL2303 class request 0x${request.toString(16)} failed: ${result.status}`);
    }
  }

  // Probe the legacy vendor-read register: succeeds on HX-family chips,
  // rejected by HXN silicon. Used only for chip-type detection. WebUSB
  // resolves a STALL with status "stall" rather than rejecting, so the
  // status decides.
  async _probeHxStatus() {
    try {
      const result = await this.device.controlTransferIn({
        requestType: "vendor",
        recipient: "device",
        request: VENDOR_READ_REQUEST,
        value: 0x8080,
        index: 0,
      }, 1);
      return result?.status === "ok";
    } catch {
      return false;
    }
  }

  // Read the raw device descriptor: WebUSB does not expose bMaxPacketSize0,
  // and bcdUSB/bcdDevice are needed as raw words for the detection ladder.
  async _readDeviceDescriptor() {
    try {
      const result = await this.device.controlTransferIn({
        requestType: "standard",
        recipient: "device",
        request: 0x06, // GET_DESCRIPTOR
        value: 0x0100, // DEVICE descriptor, index 0
        index: 0,
      }, 18);
      const bytes = result?.data;
      if (bytes && bytes.byteLength >= 14) {
        return {
          usbVersion: (bytes.getUint8(3) << 8) | bytes.getUint8(2),
          deviceClass: bytes.getUint8(4),
          maxPacketSize0: bytes.getUint8(7),
          deviceVersion: (bytes.getUint8(13) << 8) | bytes.getUint8(12),
        };
      }
    } catch {
      // Fall through to the WebUSB-attribute fallback below.
    }
    return {
      usbVersion: (Number(this.device.usbVersionMajor) << 8)
        | ((Number(this.device.usbVersionMinor) & 0x0f) << 4),
      deviceClass: Number(this.device.deviceClass),
      maxPacketSize0: 64,
      deviceVersion: (Number(this.device.deviceVersionMajor) << 8)
        | ((Number(this.device.deviceVersionMinor) & 0x0f) << 4),
    };
  }

  // The undocumented startup handshake every non-HXN driver performs
  // (kernel pl2303.c calls this sequence out as required chip init).
  async _legacyStartup() {
    await this._vendorRead(0x8484, 0);
    await this._vendorWrite(0x0404, 0);
    await this._vendorRead(0x8484, 0);
    await this._vendorRead(0x8383, 0);
    await this._vendorRead(0x8484, 0);
    await this._vendorWrite(0x0404, 1);
    await this._vendorRead(0x8484, 0);
    await this._vendorRead(0x8383, 0);
    await this._vendorWrite(0, 1);
    await this._vendorWrite(1, 0);
    await this._vendorWrite(2, this.chipType === PL2303_TYPE_01 ? 0x24 : 0x44);
  }

  async _purgeBuffers() {
    if (this._isHxn()) {
      await this._vendorWrite(RESET_HXN_REQUEST, RESET_HXN_RX_PIPE | RESET_HXN_TX_PIPE);
    } else {
      await this._vendorWrite(8, 0); // reset upstream data pipe
      await this._vendorWrite(9, 0); // reset downstream data pipe
    }
  }

  async _setFlowControlNone() {
    if (this._isHxn()) {
      await this._vendorWrite(FLOWCONTROL_HXN_REGISTER, FLOWCONTROL_HXN_NONE);
    } else {
      await this._vendorWrite(0, 0);
    }
  }

  // CDC-style line coding: the rate and the frame (pl2303LineCoding).
  async _setLineCoding(baudRate: number, framing: ChipFraming): Promise<void> {
    // Read current coding first, as every known driver does before setting.
    await this.device.controlTransferIn({
      requestType: "class",
      recipient: "interface",
      request: GET_LINE_REQUEST,
      value: 0,
      index: this._interfaceNumber,
    }, 7);
    const coding = pl2303LineCoding(baudRate, framing);
    await this._classInterfaceOut(SET_LINE_REQUEST, 0, coding.buffer);
  }

  // Write DTR|RTS as one absolute value and keep the shadow in step with the
  // chip, so setSignals() only skips a write the chip has really seen.
  async _writeControlLines(lines: number): Promise<void> {
    await this._classInterfaceOut(SET_CONTROL_REQUEST, lines, undefined);
    this._controlLines = lines;
  }

  async open(options: Partial<SerialOpenOptions> = {}): Promise<void> {
    const baudRate = Number(options.baudRate) || 9600;
    // Checked before the device is touched: a frame this chip cannot carry
    // fails here, naming it, rather than half-way through the init sequence.
    const framing = resolveChipFraming(options, "PL2303");
    // close() latches _closed and the read loop exits as soon as it is set;
    // reopening the same port object needs it cleared or no byte ever arrives.
    this._closed = false;

    await this._openDevice("PL2303");
    await this._setUpChip(async () => {
      const configuration = await this._activeConfiguration("PL2303");
      const iface = configuration.interfaces[0];
      this._interfaceNumber = iface.interfaceNumber;
      await this._claimInterface("PL2303", this._interfaceNumber);

      // The PL2303 exposes an interrupt IN endpoint (modem status) alongside
      // the bulk data pair — select bulk endpoints explicitly.
      for (const endpoint of iface.alternate.endpoints) {
        if (endpoint.type !== "bulk") {
          continue;
        }
        if (endpoint.direction === "in") {
          this._inEndpoint = endpoint.endpointNumber;
          this._inPacketSize = endpoint.packetSize || this._inPacketSize;
        } else if (endpoint.direction === "out") {
          this._outEndpoint = endpoint.endpointNumber;
        }
      }
      if (!this._inEndpoint || !this._outEndpoint) {
        throw new Error(
          `PL2303: bulk IN/OUT endpoints not found on interface ${this._interfaceNumber}`,
        );
      }

      const descriptor = await this._readDeviceDescriptor();
      // Only probe the legacy register when the ladder actually needs it.
      const needsProbe =
        Number(descriptor.deviceClass) !== 0x02
        && Number(descriptor.maxPacketSize0) === 64
        && Number(descriptor.usbVersion) === 0x200;
      const hxStatus = needsProbe ? await this._probeHxStatus() : true;
      this.chipType = detectPl2303Type({ ...descriptor, hxStatus });

      if (!this._isHxn()) {
        await this._legacyStartup();
      }
      await this._purgeBuffers();
      await this._setFlowControlNone();
      await this._setLineCoding(baudRate, framing);
      // Start with both control lines deasserted and the shadow in sync, so the
      // first setSignals() call always reflects what the chip is actually doing:
      // close() leaves the lines as they were, so the chip can still hold DTR or
      // RTS from an earlier session while a new port object's shadow reads 0.
      await this._writeControlLines(0);
    });

    this._setupStreams();
    this._watchDisconnect();
  }

  // Web Serial-style signal control: only the provided keys change; the chip
  // takes an absolute DTR|RTS value, so unspecified lines keep cached state.
  async setSignals(signals: SerialSignals = {}): Promise<void> {
    let lines = this._controlLines;
    if (signals.dataTerminalReady !== undefined) {
      lines = signals.dataTerminalReady ? lines | CONTROL_DTR : lines & ~CONTROL_DTR;
    }
    if (signals.requestToSend !== undefined) {
      lines = signals.requestToSend ? lines | CONTROL_RTS : lines & ~CONTROL_RTS;
    }
    if (lines === this._controlLines) {
      return;
    }
    await this._writeControlLines(lines);
  }

  // Input control lines, polled from the chip's control-line register (0x87,
  // or 0x80 on HXN silicon), whose bits are active low. Polled because WebUSB
  // gives no cheap way to keep the interrupt endpoint's notifications cached,
  // and a poll answers now. Taken from usb-serial-for-android, which reads the
  // same register for its first answer; not yet measured on an adapter. The
  // loopback page's control-line case is what reads it.
  async getSignals(): Promise<SerialInputSignals> {
    const hxn = this._isHxn();
    const result = await this._vendorRead(hxn ? GET_CONTROL_HXN_REGISTER : GET_CONTROL_REGISTER, 0);
    const data = result?.data;
    if (!data || data.byteLength < 1) {
      throw new Error("PL2303: control line status request returned no data");
    }
    const status = data.getUint8(0);
    const lines = hxn ? GET_CONTROL_HXN_LINES : GET_CONTROL_LINES;
    return {
      clearToSend: !(status & lines.cts),
      dataSetReady: !(status & lines.dsr),
      dataCarrierDetect: !(status & lines.dcd),
      ringIndicator: !(status & lines.ri),
    };
  }

  _setupStreams() {
    const device = this.device;
    const inEndpoint = this._inEndpoint;
    const outEndpoint = this._outEndpoint;
    const packetSize = this._inPacketSize;
    const isClosed = () => this._closed;

    // Bulk IN transfers queued on the endpoint, oldest first. Transfers on one
    // endpoint complete in the order they were issued, so draining this as a
    // FIFO keeps the byte order intact. See READ_PIPELINE_DEPTH for why more
    // than one has to be outstanding.
    let inFlight: Promise<USBInTransferResult>[] = [];
    const topUp = () => {
      while (inFlight.length < READ_PIPELINE_DEPTH && !isClosed()) {
        const transfer = device.transferIn(inEndpoint, packetSize);
        // close() aborts whatever is still queued. The pull path below awaits
        // `transfer` itself and reports the failure properly; this handler
        // exists only so a transfer nobody got to await cannot surface as an
        // unhandled rejection during teardown.
        transfer.catch(() => {});
        inFlight.push(transfer);
      }
    };
    this.readable = new ReadableStream({
      start: (controller) => {
        this._readController = controller;
      },
      // pull must not resolve until it has enqueued data (a pull that
      // resolves without enqueuing is never re-invoked — the deadlock we hit
      // in the FTDI driver). PL2303 bulk IN carries raw payload with no
      // status header, so any non-empty packet is data.
      //
      // Each transfer asks for exactly one packet. This chip does terminate a
      // multi-packet transfer properly, unlike the CH340 — but a request that
      // spans packets can only ever end on a short packet or an exact fill, and
      // there is nothing to gain from it once the queue is deep enough.
      pull: async (controller) => {
        try {
          while (!isClosed()) {
            // Topping up here, before every shift, is what guarantees the queue
            // is non-empty unless the port is closing — a pull that returns
            // without enqueuing is never called again.
            topUp();
            const transfer = inFlight.shift();
            if (!transfer) {
              return;
            }
            const result = await transfer;
            if (isClosed()) {
              // close() has ended the stream; whatever this transfer brought,
              // a stall included, must not reach the closing device.
              return;
            }
            if (result.status === "stall") {
              // Retire the pre-stall queue before clearing the halt. clearHalt()
              // cancels every transfer outstanding on the interface, and Chromium
              // surfaces a cancellation as a *rejected* promise (AbortError), not
              // as a result carrying a status — so leaving those queued means the
              // next shift awaits a cancelled transfer, whose rejection reaches
              // the catch below and errors the stream permanently. The dropped
              // promises already carry a no-op catch, so their rejections stay
              // handled, and the loop refills only once the endpoint is healthy.
              // Nothing is awaited here: a device that never retires its queued
              // transfers must not be able to wedge the read path.
              inFlight = [];
              await device.clearHalt("in", inEndpoint);
              continue;
            }
            if (result.status === "babble") {
              throw new Error("PL2303: babble on bulk IN endpoint (device sent more data than requested)");
            }
            if (result.status === "ok" && result.data && result.data.byteLength > 0) {
              controller.enqueue(new Uint8Array(
                result.data.buffer,
                result.data.byteOffset,
                result.data.byteLength,
              ));
              return;
            }
          }
        } catch (error) {
          if (!isClosed()) {
            controller.error(error);
          }
        }
      },
      cancel: () => {
        this._closed = true;
        inFlight = [];
      },
    // A stream that queues only one chunk puts the consumer's own work on the
    // critical path: nothing is re-queued on the endpoint until it has taken
    // the previous packet. Buffering a pipeline's worth lets pull keep cycling
    // transfers while the consumer is busy.
    }, new CountQueuingStrategy({ highWaterMark: READ_PIPELINE_DEPTH }));

    // Every byte of each chunk, or an error: a stalled or short bulk OUT
    // transfer resolves rather than rejects, so it is checked (writeBulkOut).
    this.writable = new WritableStream<Uint8Array<ArrayBuffer>>({
      write: (chunk) => writeBulkOut(device, outEndpoint, chunk, "PL2303"),
    });
  }

  async close() {
    this._unwatchDisconnect();
    this._closed = true;
    this._endPendingRead();
    try {
      await this.device.releaseInterface(this._interfaceNumber);
    } catch {
      // Interface may already be released or the device gone.
    }
    try {
      await this.device.close();
    } catch {
      // Ignore close errors.
    }
    // A closed port has no streams, as on Web Serial.
    this.readable = null;
    this.writable = null;
  }
}
