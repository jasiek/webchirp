// TIDRADIO TD-BL-1 BLE-to-UART programming adapter protocol, documented in
// https://github.com/PACKET-P/tidradio-bl1.
//
// Service FF00 carries two separate channels:
//   - Radio UART data: write FF02 (TX), notify FF01 (RX)
//   - Dongle AT commands: write-with-response FF22, notify FF21
//
// The dongle persists its serial baud rate across power cycles and changes it
// via AT+BAUD=<code> followed by AT+RST, which reboots the dongle and drops
// the BLE link. Querying AT+BAUD? on open avoids a reboot when the rate
// already matches the selected radio.
import type {
  BluetoothConfigureContext,
  BluetoothSerialDriver,
  BluetoothSerialProtocol,
} from "../webbluetooth-serial.ts";
import type { SerialOpenOptions } from "../serial-transport.ts";
import { errorFields } from "../error-details.ts";

const SERVICE = "0000ff00-0000-1000-8000-00805f9b34fb";
const RX = "0000ff01-0000-1000-8000-00805f9b34fb";
const TX = "0000ff02-0000-1000-8000-00805f9b34fb";
const AT_REPLY = "0000ff21-0000-1000-8000-00805f9b34fb";
const AT = "0000ff22-0000-1000-8000-00805f9b34fb";

/** Verified AT+BAUD=<code> table from PACKET-P/tidradio-bl1 docs/PROTOCOL.md. */
export const TD_BL1_BAUD_CODES: Readonly<Record<number, number>> = Object.freeze({
  9600: 2,
  38400: 5,
  57600: 6,
  115200: 7,
});

const SUPPORTED_BAUD_LIST = Object.keys(TD_BL1_BAUD_CODES).join(", ");

/** Timing knobs for the AT channel and post-reset reconnect, overrideable in tests. */
export interface TidradioBl1Options {
  /** Pause between AT+BAUD=<code> and AT+RST (ms). */
  baudWriteDelayMs?: number;
  /** How long to wait for an AT reply before timing out (ms). */
  atTimeoutMs?: number;
  /** How long to wait for gattserverdisconnected after AT+RST (ms). */
  disconnectTimeoutMs?: number;
  /** How long to wait after AT+RST before the first reconnect attempt (ms). */
  reconnectDelayMs?: number;
  /** Pause between failed reconnect attempts while the dongle boots (ms). */
  reconnectIntervalMs?: number;
  /** Total time budget for reconnecting after the initial reboot delay (ms). */
  reconnectTimeoutMs?: number;
}

interface TidradioBl1Characteristics {
  tx: BluetoothRemoteGATTCharacteristic;
  rx: BluetoothRemoteGATTCharacteristic;
  at: BluetoothRemoteGATTCharacteristic;
  atReply: BluetoothRemoteGATTCharacteristic;
}

interface AtWaiter {
  check: () => void;
  fail: (error: Error) => void;
}

// Discover and validate all four TD-BL-1 UART and AT characteristics on FF00.
// Shared by probe() and post-reset rebind() so both enforce the exact profile.
async function discoverCharacteristics(
  server: BluetoothRemoteGATTServer,
): Promise<TidradioBl1Characteristics | null> {
  const service = await server.getPrimaryService(SERVICE);
  const tx = await service.getCharacteristic(TX);
  const rx = await service.getCharacteristic(RX);
  const at = await service.getCharacteristic(AT);
  const atReply = await service.getCharacteristic(AT_REPLY);
  if (!(tx.properties.writeWithoutResponse || tx.properties.write)
    || !rx.properties.notify
    || !at.properties.write
    || !atReply.properties.notify) {
    return null;
  }
  return { tx, rx, at, atReply };
}

class TidradioBl1Protocol implements BluetoothSerialProtocol {
  name: string;
  supportsFraming: boolean;
  supportsSignals: boolean;
  rx: BluetoothRemoteGATTCharacteristic;
  tx: BluetoothRemoteGATTCharacteristic;
  at: BluetoothRemoteGATTCharacteristic;
  atReply: BluetoothRemoteGATTCharacteristic;
  baudWriteDelayMs: number;
  atTimeoutMs: number;
  disconnectTimeoutMs: number;
  reconnectDelayMs: number;
  reconnectIntervalMs: number;
  reconnectTimeoutMs: number;
  _encoder: TextEncoder;
  _decoder: TextDecoder;
  _atBuffer: string;
  _atWaiter: AtWaiter | null;
  _atAttached: boolean;
  _atSubscribed: boolean;
  _confirmedBaud: number | null;
  _onAtValue: (event: Event) => void;

  // Retain discovered characteristics without changing the dongle during probing.
  constructor(
    chars: TidradioBl1Characteristics,
    {
      baudWriteDelayMs = 300,
      atTimeoutMs = 2500,
      disconnectTimeoutMs = 2000,
      reconnectDelayMs = 6000,
      reconnectIntervalMs = 500,
      reconnectTimeoutMs = 15000,
    }: TidradioBl1Options = {},
  ) {
    this.name = "TIDRADIO TD-BL-1";
    this.supportsFraming = false;
    this.supportsSignals = false;
    this.rx = chars.rx;
    this.tx = chars.tx;
    this.at = chars.at;
    this.atReply = chars.atReply;
    this.baudWriteDelayMs = baudWriteDelayMs;
    this.atTimeoutMs = atTimeoutMs;
    this.disconnectTimeoutMs = disconnectTimeoutMs;
    this.reconnectDelayMs = reconnectDelayMs;
    this.reconnectIntervalMs = reconnectIntervalMs;
    this.reconnectTimeoutMs = reconnectTimeoutMs;
    this._encoder = new TextEncoder();
    this._decoder = new TextDecoder();
    this._atBuffer = "";
    this._atWaiter = null;
    this._atAttached = false;
    this._atSubscribed = false;
    this._confirmedBaud = null;
    this._onAtValue = (event: Event) => {
      const value = (event.target as BluetoothRemoteGATTCharacteristic).value;
      if (!value) return;
      // Copy the exact DataView window and strip NUL padding the dongle adds.
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      const text = this._decoder.decode(bytes).replace(/\0+/g, "");
      if (!text) return;
      this._atBuffer += text;
      this._atWaiter?.check();
    };
  }

  _attachAtReply(): void {
    if (this._atAttached) return;
    this.atReply.addEventListener("characteristicvaluechanged", this._onAtValue);
    this._atAttached = true;
  }

  _detachAtReply(): void {
    if (!this._atAttached) return;
    this.atReply.removeEventListener("characteristicvaluechanged", this._onAtValue);
    this._atAttached = false;
  }

  // Refuse unsupported rates and non-8N1 framing before subscribing or writing.
  validateOptions(options: SerialOpenOptions): void {
    if (!Number.isInteger(options.baudRate)
      || !Object.prototype.hasOwnProperty.call(TD_BL1_BAUD_CODES, options.baudRate)) {
      throw new Error(
        `TIDRADIO TD-BL-1 supports ${SUPPORTED_BAUD_LIST} baud (got ${options.baudRate}).`,
      );
    }
    if ((options.dataBits ?? 8) !== 8 || (options.stopBits ?? 1) !== 1
      || (options.parity ?? "none") !== "none"
      || (options.flowControl ?? "none") !== "none") {
      throw new Error("TIDRADIO TD-BL-1 supports 8N1 without flow control only.");
    }
  }

  // Write one AT command to FF22 (with response) and wait for its OK-terminated
  // reply on FF21. Listening starts before the write resolves so fast replies
  // are never missed.
  async _sendAtCommand(command: string, signal: AbortSignal): Promise<string> {
    if (signal.aborted) {
      throw new Error("Bluetooth serial port was closed.");
    }
    this._atBuffer = "";
    const reply = new Promise<string>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (this._atWaiter === waiter) this._atWaiter = null;
      };
      const onAbort = () => {
        cleanup();
        reject(new Error("Bluetooth serial port was closed."));
      };
      const waiter: AtWaiter = {
        check: () => {
          const match = /^([\s\S]*?)\r?\n?OK\s*$/.exec(this._atBuffer);
          if (match) {
            cleanup();
            resolve(match[1].trim());
          } else if (/ERROR/i.test(this._atBuffer)) {
            cleanup();
            reject(new Error(`TIDRADIO TD-BL-1 rejected ${command}: ${this._atBuffer.trim()}`));
          }
        },
        fail: (error: Error) => {
          cleanup();
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        waiter.fail(new Error(`TIDRADIO TD-BL-1 timed out waiting for reply to ${command}.`));
      }, this.atTimeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      this._atWaiter = waiter;
    });
    // Prevent an unhandled rejection if the write throws or closes first.
    reply.catch(() => {});
    // FF22 silently ignores write-without-response; AT commands require a response.
    try {
      await this.at.writeValueWithResponse(this._encoder.encode(`${command}\r\n`));
    } catch (error) {
      this._atWaiter?.fail(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    return reply;
  }

  async _queryBaud(signal: AbortSignal): Promise<number> {
    const reply = await this._sendAtCommand("AT+BAUD?", signal);
    const match = /\+BAUD:\s*(\d+)/.exec(reply);
    if (!match) {
      throw new Error(
        `TIDRADIO TD-BL-1 returned an unexpected AT+BAUD? reply: ${JSON.stringify(reply)}`,
      );
    }
    return Number(match[1]);
  }

  // Subscribe to FF21, skip rebooting when the dongle's confirmed rate already
  // matches, otherwise store the code, reboot with AT+RST, reconnect, and verify.
  async configure(
    options: SerialOpenOptions,
    _previous: SerialOpenOptions | null,
    context: BluetoothConfigureContext,
  ): Promise<void> {
    if (this._confirmedBaud === options.baudRate) return;
    const code = TD_BL1_BAUD_CODES[options.baudRate];
    if (code === undefined) {
      throw new Error(
        `TIDRADIO TD-BL-1 supports ${SUPPORTED_BAUD_LIST} baud (got ${options.baudRate}).`,
      );
    }
    if (!this._atSubscribed) {
      this._attachAtReply();
      try {
        await this.atReply.startNotifications();
        this._atSubscribed = true;
      } catch (error) {
        this._detachAtReply();
        throw error;
      }
    }
    if (this._confirmedBaud === null) {
      const currentBaud = await this._queryBaud(context.signal);
      this._confirmedBaud = currentBaud;
      if (currentBaud === options.baudRate) return;
    }

    // Clear the confirmed rate before changing it so a rollback after a partial
    // failure re-queries the dongle instead of trusting stale port options.
    this._confirmedBaud = null;
    await this.at.writeValueWithResponse(this._encoder.encode(`AT+BAUD=${code}\r\n`));
    await context.delay(this.baudWriteDelayMs);
    await context.reconnectAfterReset(
      // Let AT+RST write failures propagate: WebBluetoothSerialPort suppresses
      // a rejection only when the expected GATT disconnect follows, and keeps
      // the live subscriptions intact for rollback if the write failed locally.
      () => this.at.writeValueWithResponse(this._encoder.encode("AT+RST\r\n")),
      async (server) => {
        const chars = await discoverCharacteristics(server);
        if (context.signal.aborted) {
          throw new Error("Bluetooth serial port was closed.");
        }
        if (!chars) {
          throw new Error("TIDRADIO TD-BL-1 characteristics were missing after reset.");
        }
        this.tx = chars.tx;
        this.rx = chars.rx;
        this.at = chars.at;
        this.atReply = chars.atReply;
        this._attachAtReply();
        try {
          await this.atReply.startNotifications();
          this._atSubscribed = true;
        } catch (error) {
          this._detachAtReply();
          throw error;
        }
        return this.rx;
      },
      {
        disconnectTimeoutMs: this.disconnectTimeoutMs,
        reconnectDelayMs: this.reconnectDelayMs,
        reconnectIntervalMs: this.reconnectIntervalMs,
        reconnectTimeoutMs: this.reconnectTimeoutMs,
      },
    );

    const verifiedBaud = await this._queryBaud(context.signal);
    this._confirmedBaud = verifiedBaud;
    if (verifiedBaud !== options.baudRate) {
      throw new Error(
        `TIDRADIO TD-BL-1 reported ${verifiedBaud} baud after switching to ${options.baudRate} baud.`,
      );
    }
  }

  // Twenty bytes fits the default ATT MTU (23 - 3). Write without response is
  // verified faster on FF02; fall back to acknowledged writes if needed.
  async write(bytes: Uint8Array): Promise<void> {
    const withoutResponse = this.tx.properties.writeWithoutResponse;
    for (let offset = 0; offset < bytes.length; offset += 20) {
      const chunk = bytes.slice(offset, offset + 20);
      if (withoutResponse) await this.tx.writeValueWithoutResponse(chunk);
      else await this.tx.writeValueWithResponse(chunk);
    }
  }

  // No DTR/RTS command is known for this adapter.
  async setSignals(): Promise<void> {
    throw new Error("TIDRADIO TD-BL-1 does not support DTR/RTS control lines.");
  }

  // Drop the FF21 listener and abort any in-flight AT wait on port close/loss.
  close(reason?: Error): void {
    this._atWaiter?.fail(reason || new Error("Bluetooth serial port was closed."));
    this._detachAtReply();
    this._atSubscribed = false;
    this._atBuffer = "";
  }
}

export const tidradioBl1Driver: BluetoothSerialDriver = {
  name: "TIDRADIO TD-BL-1",
  // The dongle advertises service FF00 alongside many unrelated BLE gadgets,
  // so filter the chooser on its advertised name ("TIDRADIO KIT") while still
  // matching the full GATT profile during probe().
  filters: [{ namePrefix: "TIDRADIO" }],
  optionalServices: [SERVICE],
  // Match the complete UART + AT GATT profile, never the advertised name.
  // Only missing attributes mean a mismatch; link/permission failures propagate.
  async probe(server: BluetoothRemoteGATTServer, options?: TidradioBl1Options) {
    try {
      const chars = await discoverCharacteristics(server);
      if (!chars) return null;
      return new TidradioBl1Protocol(chars, options);
    } catch (error) {
      if (errorFields(error).name === "NotFoundError") return null;
      throw error;
    }
  },
};
