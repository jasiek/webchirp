import { bt1adDriver } from "./webbluetooth/bt-1ad.ts";
import { ffe0UartDriver } from "./webbluetooth/ffe0-uart.ts";
import { tidradioBl1Driver } from "./webbluetooth/tidradio-bl1.ts";
import { errorFields } from "./error-details.ts";
import { createDisconnectNotifier } from "./serial-transport.ts";
import type {
  DisconnectNotifier,
  SerialDisconnectPayload,
  SerialOpenOptions,
  SerialSignals,
  SerialTransport,
  SerialTransportCapabilities,
} from "./serial-transport.ts";

/** Timing overrides for a protocol-initiated adapter reset and reconnect. */
export interface BluetoothResetReconnectOptions {
  /** How long to wait for the reset command write itself before timing out. */
  resetTimeoutMs?: number;
  /** How long to wait for gattserverdisconnected after the reset command. */
  disconnectTimeoutMs?: number;
  /** How long to wait after the link drops before the first reconnect attempt. */
  reconnectDelayMs?: number;
  /** Pause between failed reconnect attempts while the adapter boots. */
  reconnectIntervalMs?: number;
  /** Total time budget for reconnecting after the initial reboot delay. */
  reconnectTimeoutMs?: number;
}

/**
 * Port lifecycle helpers handed to a protocol's configure() call so adapters
 * whose baud change reboots the dongle can reconnect without breaking streams
 * or firing a spurious port-loss event.
 */
export interface BluetoothConfigureContext {
  /** Aborted when the port closes so pending waits or retries exit at once. */
  signal: AbortSignal;
  /** Pause for ms unless the port closes first. */
  delay: (ms: number) => Promise<void>;
  /**
   * Run triggerReset(), wait for the expected GATT drop and reboot, reconnect
   * the same BluetoothDevice, call rebind() to discover fresh characteristics
   * and re-subscribe RX notifications onto the existing streams.
   */
  reconnectAfterReset: (
    triggerReset: () => Promise<void>,
    rebind: (
      server: BluetoothRemoteGATTServer,
      attemptSignal: AbortSignal,
    ) => Promise<BluetoothRemoteGATTCharacteristic>,
    options?: BluetoothResetReconnectOptions,
  ) => Promise<void>;
}

/**
 * A matched adapter's UART protocol, as a profile's probe() returns it
 * (web/js/webbluetooth/bt-1ad.ts, ffe0-uart.ts and tidradio-bl1.ts).
 */
export interface BluetoothSerialProtocol {
  /** How the debug panel names the adapter. */
  name: string;
  supportsFraming: boolean;
  supportsSignals: boolean;
  /** Where received bytes arrive. */
  rx: BluetoothRemoteGATTCharacteristic;
  /**
   * Throws on
   * settings the adapter cannot carry, before any command is sent.
   */
  validateOptions: (options: SerialOpenOptions) => void;
  configure: (
    options: SerialOpenOptions,
    previous: SerialOpenOptions | null,
    context: BluetoothConfigureContext,
  ) => Promise<void>;
  write: (bytes: Uint8Array, signal?: AbortSignal) => Promise<void>;
  setSignals: (signals: SerialSignals) => Promise<void>;
  /** Release protocol-owned listeners and pending waits when the port closes or disconnects. */
  close?: (reason?: Error) => void;
}

/**
 * One adapter profile: what the chooser filters on and how to recognise the
 * adapter once connected.
 */
export interface BluetoothSerialDriver {
  name: string;
  filters: BluetoothLEScanFilter[];
  optionalServices: BluetoothServiceUUID[];
  /** The protocol for a matching adapter, or null for a mismatch. */
  probe: (
    server: BluetoothRemoteGATTServer,
    options?: object,
    signal?: AbortSignal,
  ) => Promise<BluetoothSerialProtocol | null>;
}

// Read the Error attached when aborting a port session, falling back to the
// intentional-close message when no Error reason was supplied.
function signalAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Bluetooth serial port was closed.");
}

// Race an in-flight operation against a session AbortSignal so a stalled GATT
// call never blocks open(), queued writes or close(). Any late rejection from
// the abandoned promise is absorbed.
function raceWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    operation.catch(() => {});
    return Promise.reject(signalAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(signalAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

// Pause for ms unless signal aborts first, clearing the timer either way so a
// port close during a reboot settle never hangs close() or leaks a timer.
function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signalAbortError(signal));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signalAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// Wait for an expected disconnect signal up to timeoutMs (or until signal aborts),
// clearing timers and listeners as soon as any condition settles.
function waitForDisconnectOrTimeout(
  disconnected: Promise<void>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || timeoutMs <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    signal.addEventListener("abort", finish, { once: true });
    void disconnected.then(finish);
  });
}

// Race an in-flight GATT operation against both the reconnect deadline and the
// port's close signal so a slow or stalled GATT call cannot outlive the budget
// or block close(). Any late rejection from the losing promise is absorbed.
function raceWithDeadlineAndAbort<T>(
  operation: Promise<T>,
  deadline: number,
  signal: AbortSignal,
  onTimeout: () => Error,
): Promise<T> {
  if (signal.aborted) {
    operation.catch(() => {});
    return Promise.reject(signalAbortError(signal));
  }
  const remaining = deadline - performance.now();
  if (remaining <= 0) {
    operation.catch(() => {});
    return Promise.reject(onTimeout());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signalAbortError(signal));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(onTimeout());
    }, remaining);
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

// Register adapter profiles here; chooser permissions and probing share this list.
export const BLUETOOTH_SERIAL_DRIVERS: BluetoothSerialDriver[] = [
  bt1adDriver,
  ffe0UartDriver,
  tidradioBl1Driver,
];

interface GattOwnerSession {
  token: symbol;
  signal: AbortSignal;
}

// Track which open WebBluetoothSerialPort session currently owns a shared
// BluetoothRemoteGATTServer. requestPort() creates a new wrapper each time the
// user picks the same device, so late cleanup from an abandoned wrapper must
// check ownership here before calling gatt.disconnect().
const ACTIVE_GATT_OWNER = new WeakMap<BluetoothRemoteGATTServer, GattOwnerSession>();

// Present the dongle as a serial transport (web/js/serial-transport.ts) so the
// existing buffered bridge and every CHIRP driver retain ownership of radio
// handshakes and memory formats.
export class WebBluetoothSerialPort implements SerialTransport {
  device: BluetoothDevice;
  _lossNotifier: DisconnectNotifier;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  _controller: ReadableStreamDefaultController<Uint8Array> | null;
  _driver: BluetoothSerialProtocol | null;
  _rx: BluetoothRemoteGATTCharacteristic | null;
  _options: SerialOpenOptions | null;
  _queue: Promise<void>;
  _closeController: AbortController | null;
  _sessionToken: symbol | null;
  _reconnecting: boolean;
  _onResetDisconnect: (() => void) | null;
  _drivers: BluetoothSerialDriver[];
  _driverOptions: { [option: string]: unknown };
  driverName: string | null;
  _onValue: (event: Event) => void;
  _onDisconnect: () => void;

  // Keep GATT state on the port; it survives UART-rate changes without a picker.
  /**
   * @param options drivers to probe, plus options handed to each probe().
   */
  constructor(
    device: BluetoothDevice,
    { drivers = BLUETOOTH_SERIAL_DRIVERS, ...driverOptions }: { drivers?: BluetoothSerialDriver[]; [option: string]: unknown } = {},
  ) {
    this.device = device;
    this._lossNotifier = createDisconnectNotifier(this);
    this.readable = null;
    this.writable = null;
    this._controller = null;
    this._driver = null;
    this._rx = null;
    this._options = null;
    this._queue = Promise.resolve();
    this._closeController = null;
    this._sessionToken = null;
    this._reconnecting = false;
    this._onResetDisconnect = null;
    this._drivers = drivers;
    this._driverOptions = driverOptions;
    this.driverName = null;
    this._onValue = (event: Event) => {
      const value = (event.target as BluetoothRemoteGATTCharacteristic).value;
      if (value && this._controller) {
        // Copy the DataView's exact window; browsers may reuse its buffer.
        this._controller.enqueue(new Uint8Array(
          value.buffer, value.byteOffset, value.byteLength,
        ).slice());
      }
    };
    this._onDisconnect = () => {
      if (this._reconnecting) {
        this._onResetDisconnect?.();
        return;
      }
      const error = new Error("Bluetooth serial adapter disconnected.");
      this.device.removeEventListener("gattserverdisconnected", this._onDisconnect);
      this._closeController?.abort(error);
      this._rx?.removeEventListener("characteristicvaluechanged", this._onValue);
      this._controller?.error(error);
      this._controller = null;
      this._driver?.close?.(error);
      this._lossNotifier.fire();
    };
  }

  get transport() {
    return "webbluetooth";
  }

  // What the matched adapter profile can do. Framing and DTR/RTS are the
  // profile's to declare (BT-1AD and TD-BL-1 have neither); before open() no
  // profile is matched, so nothing beyond the rate is promised. Reconfigure
  // always happens in place so readable and writable survive it (including when
  // an adapter such as TD-BL-1 reboots and reconnects its GATT link underneath).
  get capabilities(): SerialTransportCapabilities {
    return {
      framing: Boolean(this._driver?.supportsFraming),
      signals: Boolean(this._driver?.supportsSignals),
      reconfigure: "update",
    };
  }

  // A Bluetooth adapter has no USBDevice and no USB ids to report.
  get usbDevice() {
    return null;
  }

  getInfo() {
    return {};
  }

  // How the debug panel names the port, since there are no USB ids.
  get displayName() {
    return this.driverName || "BLE serial adapter";
  }

  // Contract: register a loss callback, get its unsubscribe back. Fired once
  // when the GATT link drops while open, never for close().
  onDisconnect(callback: (payload: SerialDisconnectPayload) => void): () => void {
    return this._lossNotifier.subscribe(callback);
  }

  // Serialize GATT operations: overlapping writes can fail with "busy" even
  // when they target different characteristics on the same connection. Bound
  // every queued step by the active session's AbortSignal so a stalled GATT
  // write or configure never blocks close().
  _enqueue(operation: () => Promise<void>): Promise<void> {
    const sessionToken = this._sessionToken;
    const signal = this._closeController?.signal;
    if (!sessionToken || !signal || signal.aborted) {
      return Promise.reject(new Error("Bluetooth serial port is not connected."));
    }
    const pending = this._queue.then(() => {
      if (signal.aborted || this._sessionToken !== sessionToken) {
        return Promise.reject(signalAbortError(signal));
      }
      const run = Promise.resolve().then(operation);
      return raceWithAbort(run, signal);
    });
    this._queue = pending.catch(() => {});
    return pending;
  }

  // Discover only the verified UART characteristics and subscribe before any
  // radio traffic can arrive. Every failed open cleans up its partial session.
  async open(options: SerialOpenOptions): Promise<void> {
    if (this._driver || this._closeController) {
      throw new Error("Bluetooth serial port is already open.");
    }
    // Null when the site may not reach the device's GATT server.
    const gatt = this.device.gatt;
    if (!gatt) {
      throw new Error("The Bluetooth device does not expose a GATT server.");
    }
    const existingOwner = ACTIVE_GATT_OWNER.get(gatt);
    if (existingOwner && !existingOwner.signal.aborted) {
      throw new Error("Bluetooth serial port is already open.");
    }
    this.driverName = null;
    const closeController = new AbortController();
    const signal = closeController.signal;
    const sessionToken = Symbol("webbluetooth-session");
    this._closeController = closeController;
    this._sessionToken = sessionToken;
    ACTIVE_GATT_OWNER.set(gatt, { token: sessionToken, signal });
    const disconnectIfOwned = () => {
      const owner = ACTIVE_GATT_OWNER.get(gatt);
      if ((!owner || owner.token === sessionToken) && gatt.connected) {
        gatt.disconnect();
      }
    };
    this.device.addEventListener("gattserverdisconnected", this._onDisconnect);
    try {
      const connectPromise = gatt.connect();
      void connectPromise.then(
        () => {
          if (signal.aborted || this._sessionToken !== sessionToken) {
            disconnectIfOwned();
          }
        },
        () => {},
      );
      const server = await raceWithAbort(connectPromise, signal);

      let matched: BluetoothSerialProtocol | null = null;
      for (const driver of this._drivers) {
        const probePromise = driver.probe(server, this._driverOptions, signal);
        void probePromise.then(
          (lateDriver) => {
            if (signal.aborted || this._sessionToken !== sessionToken) {
              lateDriver?.close?.();
            }
          },
          () => {},
        );
        matched = await raceWithAbort(probePromise, signal);
        if (matched) break;
      }
      if (!matched) {
        throw new Error("No supported BLE serial driver matched the selected device.");
      }
      this._driver = matched;
      this.driverName = matched.name;
      matched.validateOptions(options);
      const rx = matched.rx;
      this._rx = rx;
      this.readable = new ReadableStream({
        start: (controller) => { this._controller = controller; },
        cancel: () => { this._controller = null; },
      });
      this.writable = new WritableStream({
        write: (bytes) => this._write(bytes),
      });
      rx.addEventListener("characteristicvaluechanged", this._onValue);
      // startNotifications also enables indications; the browser sends their
      // ATT confirmations, which are not part of the UART byte stream.
      const subscribePromise = rx.startNotifications();
      void subscribePromise.then(
        () => {
          if (signal.aborted || this._sessionToken !== sessionToken) {
            rx.removeEventListener("characteristicvaluechanged", this._onValue);
          }
        },
        () => {},
      );
      await raceWithAbort(subscribePromise, signal);
      await this.reconfigure(options);
      if (signal.aborted || this._sessionToken !== sessionToken) {
        throw signalAbortError(signal);
      }
      if (!gatt.connected) {
        throw new Error("Bluetooth adapter disconnected while opening the serial port.");
      }
      this._lossNotifier.arm();
    } catch (error) {
      if (this._sessionToken === sessionToken) {
        await this.close();
      } else {
        disconnectIfOwned();
      }
      throw error;
    }
  }

  // Run an adapter reset that intentionally drops the GATT link (such as
  // TD-BL-1's AT+RST after AT+BAUD=), reconnect the same BluetoothDevice, and
  // rebind RX notifications onto the existing streams without reporting loss.
  async _reconnectAfterReset(
    triggerReset: () => Promise<void>,
    rebind: (
      server: BluetoothRemoteGATTServer,
      attemptSignal: AbortSignal,
    ) => Promise<BluetoothRemoteGATTCharacteristic>,
    {
      resetTimeoutMs,
      disconnectTimeoutMs = 2000,
      reconnectDelayMs = 6000,
      reconnectIntervalMs = 500,
      reconnectTimeoutMs = 15000,
    }: BluetoothResetReconnectOptions = {},
  ): Promise<void> {
    const gatt = this.device.gatt;
    const signal = this._closeController?.signal;
    const driver = this._driver;
    const sessionToken = this._sessionToken;
    if (!gatt || !signal || signal.aborted || !driver || !sessionToken) {
      throw new Error("Bluetooth serial port is not connected.");
    }
    // Disconnect only when no newer wrapper session owns this GATT server.
    const disconnectIfOwned = () => {
      const owner = ACTIVE_GATT_OWNER.get(gatt);
      if ((!owner || owner.token === sessionToken) && gatt.connected) {
        gatt.disconnect();
      }
    };
    const closeDriverIfOwned = (reason?: Error) => {
      if (this._driver !== driver || this._sessionToken === sessionToken) {
        driver.close?.(reason);
      }
    };

    this._reconnecting = true;

    let sawDisconnect = false;
    let resolveDisconnect: (() => void) | null = null;
    const disconnected = new Promise<void>((resolve) => {
      resolveDisconnect = () => {
        sawDisconnect = true;
        resolve();
      };
    });
    this._onResetDisconnect = () => resolveDisconnect?.();

    let reconnected = false;
    let preservedLiveLink = false;
    let terminalFailure: unknown = null;
    try {
      // Keep RX and protocol listeners attached while the reset command runs so
      // final bytes delivered before the link drops are not lost, and so a
      // recoverable write error on a still-live link leaves the port intact.
      // Bound the write itself by resetTimeoutMs, the close signal and the
      // expected disconnect so a stalled reset write never hangs reconfigure or
      // close().
      let resetWriteError: unknown = null;
      let resetWriteTimedOut = false;
      const resetBudgetMs = resetTimeoutMs ?? disconnectTimeoutMs;
      try {
        const triggerPromise = Promise.resolve().then(() => triggerReset());
        triggerPromise.catch(() => {});
        await raceWithDeadlineAndAbort(
          Promise.race([triggerPromise, disconnected]),
          performance.now() + Math.max(0, resetBudgetMs),
          signal,
          () => {
            resetWriteTimedOut = true;
            return new Error("Timed out writing reset command to Bluetooth adapter.");
          },
        );
      } catch (error) {
        resetWriteError = error;
      }
      if (signal.aborted) {
        throw signalAbortError(signal);
      }

      if (resetWriteError !== null) {
        // A reset write can reject before gattserverdisconnected arrives from
        // the OS BLE stack; wait up to the configured disconnectTimeoutMs
        // window to distinguish a delayed disconnect from a write failure that
        // left the GATT session alive.
        if (!resetWriteTimedOut && !sawDisconnect && gatt.connected) {
          await waitForDisconnectOrTimeout(disconnected, Math.max(0, disconnectTimeoutMs), signal);
        }
        if (signal.aborted) {
          throw signalAbortError(signal);
        }
        if (!sawDisconnect && gatt.connected) {
          preservedLiveLink = true;
          throw resetWriteError;
        }
      } else {
        // Wait for the reset to drop the GATT link unless it already dropped
        // while triggerReset() was in flight.
        if (!sawDisconnect && gatt.connected) {
          await waitForDisconnectOrTimeout(disconnected, disconnectTimeoutMs, signal);
        }
        if (signal.aborted) {
          throw signalAbortError(signal);
        }
        if (gatt.connected) {
          disconnectIfOwned();
        }
      }

      // The pre-reset GATT link is now gone: detach listeners from the
      // invalidated characteristics before waiting for the reboot.
      this._rx?.removeEventListener("characteristicvaluechanged", this._onValue);
      closeDriverIfOwned();

      // Allow the dongle to finish rebooting before probing GATT again.
      await delayWithAbort(reconnectDelayMs, signal);

      const deadline = performance.now() + Math.max(0, reconnectTimeoutMs);
      const retryIntervalMs = Math.max(1, reconnectIntervalMs);
      let lastError: unknown = null;
      let lastSubstantiveError: unknown = null;
      let activeAttempt: symbol | null = null;
      while (!signal.aborted) {
        const attemptToken = Symbol("reconnect-attempt");
        activeAttempt = attemptToken;
        const attemptController = new AbortController();
        const attemptSignal = attemptController.signal;
        const abortAttempt = (reason?: unknown) => {
          if (!attemptSignal.aborted) {
            attemptController.abort(reason);
          }
        };
        const onOuterAbort = () => abortAttempt(signalAbortError(signal));
        signal.addEventListener("abort", onOuterAbort, { once: true });
        let attemptTimedOut = false;
        const onTimeout = () => {
          attemptTimedOut = true;
          const timeoutError = new Error("Timed out waiting for Bluetooth adapter to reconnect.");
          abortAttempt(timeoutError);
          return timeoutError;
        };
        const cleanupLateConnection = (lateRx?: BluetoothRemoteGATTCharacteristic) => {
          if (lateRx && (!reconnected || this._rx !== lateRx)) {
            lateRx.removeEventListener("characteristicvaluechanged", this._onValue);
          }
          if (!reconnected && activeAttempt === attemptToken) {
            closeDriverIfOwned();
            disconnectIfOwned();
          }
        };
        try {
          const connectPromise = gatt.connect();
          void connectPromise.then(
            () => {
              if (attemptSignal.aborted || signal.aborted) cleanupLateConnection();
            },
            () => {},
          );
          const server = await raceWithDeadlineAndAbort(connectPromise, deadline, signal, onTimeout);

          const rebindPromise = rebind(server, attemptSignal);
          void rebindPromise.then(
            () => {
              if (attemptSignal.aborted || signal.aborted) cleanupLateConnection();
            },
            () => {},
          );
          const rx = await raceWithDeadlineAndAbort(rebindPromise, deadline, signal, onTimeout);

          this._rx = rx;
          rx.addEventListener("characteristicvaluechanged", this._onValue);
          const subscribePromise = rx.startNotifications();
          void subscribePromise.then(
            () => {
              if (attemptSignal.aborted || signal.aborted) cleanupLateConnection(rx);
            },
            () => {},
          );
          await raceWithDeadlineAndAbort(subscribePromise, deadline, signal, onTimeout);

          if (!gatt.connected) {
            throw new Error("Bluetooth adapter disconnected while reconnecting after reset.");
          }
          signal.removeEventListener("abort", onOuterAbort);
          reconnected = true;
          return;
        } catch (error) {
          signal.removeEventListener("abort", onOuterAbort);
          const timedOut = attemptTimedOut;
          abortAttempt(error);
          this._rx?.removeEventListener("characteristicvaluechanged", this._onValue);
          closeDriverIfOwned();
          if (signal.aborted) {
            disconnectIfOwned();
            throw signalAbortError(signal);
          }
          lastError = error;
          if (!timedOut) {
            lastSubstantiveError = error;
          }
          disconnectIfOwned();
          if (timedOut) {
            break;
          }
          const remaining = deadline - performance.now();
          if (remaining <= 0) {
            break;
          }
          const pause = Math.min(retryIntervalMs, remaining);
          if (pause >= remaining) {
            break;
          }
          await delayWithAbort(pause, signal);
          if (performance.now() >= deadline) {
            break;
          }
        }
      }
      if (signal.aborted) {
        throw signalAbortError(signal);
      }
      const causeError = lastSubstantiveError ?? lastError;
      const causeFields = errorFields(causeError);
      const causeName = typeof causeFields.name === "string" && causeFields.name ? causeFields.name : "";
      const causeMessage = typeof causeFields.message === "string" && causeFields.message
        ? causeFields.message
        : (typeof causeError === "string" ? causeError : "");
      const detail = causeName && causeName !== "Error" && causeMessage
        ? `${causeName}: ${causeMessage}`
        : (causeMessage || causeName);
      const wrapped = new Error(
        `Bluetooth adapter did not reconnect after resetting${detail ? `: ${detail}` : "."}`,
        causeError !== null && causeError !== undefined ? { cause: causeError } : undefined,
      );
      if (causeName && causeName !== "Error") {
        wrapped.name = causeName;
      }
      if (typeof causeFields.stack === "string" && causeFields.stack.length > 0) {
        const ownStack = typeof wrapped.stack === "string" && wrapped.stack.length > 0
          ? `${wrapped.stack}\n`
          : "";
        wrapped.stack = `${ownStack}Caused by: ${causeFields.stack}`;
      }
      throw wrapped;
    } catch (error) {
      terminalFailure = error;
      throw error;
    } finally {
      this._onResetDisconnect = null;
      if (!reconnected && !preservedLiveLink && !signal.aborted) {
        // Never leave a live GATT connection behind with RX detached.
        disconnectIfOwned();
        if (ACTIVE_GATT_OWNER.get(gatt)?.token === sessionToken) {
          ACTIVE_GATT_OWNER.delete(gatt);
        }
        this._reconnecting = false;
        const disconnectError = new Error("Bluetooth serial adapter disconnected.");
        if (this._sessionToken === sessionToken) {
          this.device.removeEventListener("gattserverdisconnected", this._onDisconnect);
          // Abort the session with the terminal reconnect failure before firing
          // loss callbacks so a listener that calls close() (such as
          // SerialBridge._handleTransportDisconnect) cannot overwrite the
          // queued operation's underlying GATT error with "port was closed".
          this._closeController?.abort(
            terminalFailure instanceof Error ? terminalFailure : disconnectError,
          );
          this._controller?.error(disconnectError);
          this._controller = null;
        }
        closeDriverIfOwned(disconnectError);
        this._lossNotifier.fire();
      } else {
        this._reconnecting = false;
      }
    }
  }

  // Serialize device-specific UART changes with outgoing data on the same link.
  async reconfigure(options: SerialOpenOptions): Promise<void> {
    this._driver?.validateOptions(options);
    await this._enqueue(async () => {
      const signal = this._closeController?.signal;
      const sessionToken = this._sessionToken;
      if (!this.device.gatt?.connected || !this._driver || !signal || signal.aborted || !sessionToken) {
        throw new Error("Bluetooth serial port is not connected.");
      }
      await this._driver.configure(options, this._options, {
        signal,
        delay: (ms) => delayWithAbort(ms, signal),
        reconnectAfterReset: (triggerReset, rebind, resetOptions) =>
          this._reconnectAfterReset(triggerReset, rebind, resetOptions),
      });
      if (signal.aborted || this._sessionToken !== sessionToken) {
        throw signalAbortError(signal);
      }
      if (!this.device.gatt?.connected) {
        throw new Error("Bluetooth adapter disconnected while setting the baud rate.");
      }
      this._options = { ...options };
    });
  }

  // Copy outgoing bytes and let the matched driver encode and split them in order.
  async _write(bytes: Uint8Array): Promise<void> {
    const data = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice();
    await this._enqueue(async () => {
      const signal = this._closeController?.signal;
      if (!this.device.gatt?.connected || !this._driver || !signal || signal.aborted) {
        throw new Error("Bluetooth serial port is not connected.");
      }
      await this._driver.write(data, signal);
    });
  }

  // Forward optional control-line operations to the matched adapter protocol.
  async setSignals(signals: SerialSignals): Promise<void> {
    await this._enqueue(async () => {
      const signal = this._closeController?.signal;
      if (!this.device.gatt?.connected || !this._driver || !signal || signal.aborted) {
        throw new Error("Bluetooth serial port is not connected.");
      }
      await this._driver.setSignals(signals);
    });
  }

  // Remove callbacks before intentional disconnect so it is never reported
  // as device loss. Safe after a partial open or an actual link loss.
  async close() {
    this._lossNotifier.disarm();
    const closeController = this._closeController;
    const driver = this._driver;
    const rx = this._rx;
    const controller = this._controller;
    const sessionToken = this._sessionToken;
    this._closeController = null;
    this._sessionToken = null;
    this._reconnecting = false;
    this._onResetDisconnect = null;
    this._driver = null;
    this._rx = null;
    this._options = null;
    this._controller = null;
    this.readable = null;
    this.writable = null;

    closeController?.abort(new Error("Bluetooth serial port was closed."));
    driver?.close?.();
    this.device.removeEventListener("gattserverdisconnected", this._onDisconnect);
    rx?.removeEventListener("characteristicvaluechanged", this._onValue);
    try {
      controller?.close();
    } catch {
      // Stream controller may already be closed or errored on link loss.
    }
    // Disconnect immediately instead of waiting for a stuck GATT operation,
    // unless a newer wrapper has already taken ownership of this GATT server.
    const gatt = this.device.gatt;
    if (gatt && sessionToken && ACTIVE_GATT_OWNER.get(gatt)?.token === sessionToken) {
      ACTIVE_GATT_OWNER.delete(gatt);
      gatt.disconnect();
    }
    await this._queue;
    driver?.close?.();
  }
}

// Request devices advertised by registered profiles and permit their services.
// Detection occurs during open, so failed probes use the normal port cleanup.
export function createWebBluetoothSerial(
  { drivers = BLUETOOTH_SERIAL_DRIVERS }: { drivers?: BluetoothSerialDriver[] } = {},
): { requestPort(): Promise<WebBluetoothSerialPort> } {
  return {
    // Keep the picker call within the user gesture, before any async discovery.
    async requestPort() {
      if (!navigator.bluetooth) {
        throw new Error("Web Bluetooth is not available in this browser.");
      }
      const device = await navigator.bluetooth.requestDevice({
        filters: drivers.flatMap((driver) => driver.filters),
        optionalServices: [...new Set(drivers.flatMap((driver) => driver.optionalServices))],
      });
      return new WebBluetoothSerialPort(device, { drivers });
    },
  };
}
