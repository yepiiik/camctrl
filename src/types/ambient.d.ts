declare module 'selfsigned' {
  export interface SelfSignedAttribute {
    name?: string;
    shortName?: string;
    value?: string;
  }

  export interface SelfSignedAltName {
    type: number;
    value?: string;
    ip?: string;
  }

  export interface SelfSignedExtension {
    name: string;
    altNames?: SelfSignedAltName[];
    [key: string]: unknown;
  }

  export interface SelfSignedOptions {
    days?: number;
    keySize?: number;
    algorithm?: string;
    extensions?: SelfSignedExtension[];
    [key: string]: unknown;
  }

  export interface SelfSignedResult {
    private: string;
    public: string;
    cert: string;
  }

  export function generate(
    attrs?: SelfSignedAttribute[] | null,
    options?: SelfSignedOptions
  ): SelfSignedResult;
}

interface AbsoluteOrientationSensorErrorEvent extends Event {
  readonly error: DOMException;
}

interface AbsoluteOrientationSensorInstance extends EventTarget {
  readonly quaternion: ReadonlyArray<number> | null;
  readonly activated: boolean;
  start(): void;
  stop(): void;
  addEventListener(
    type: 'reading',
    listener: (ev: Event) => void,
    options?: boolean | AddEventListenerOptions
  ): void;
  addEventListener(
    type: 'error',
    listener: (ev: AbsoluteOrientationSensorErrorEvent) => void,
    options?: boolean | AddEventListenerOptions
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions
  ): void;
}

interface AbsoluteOrientationSensorConstructor {
  new (options?: {
    frequency?: number;
    referenceFrame?: 'device' | 'screen';
  }): AbsoluteOrientationSensorInstance;
}

interface Window {
  AbsoluteOrientationSensor?: AbsoluteOrientationSensorConstructor;
}
