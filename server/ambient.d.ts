declare module "ws" {
  import type { EventEmitter } from "node:events";

  class WebSocket extends EventEmitter {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly readyState: number;
    constructor(address: string, options?: Record<string, any>);
    send(data: string | Buffer | ArrayBufferView, cb?: (err?: Error) => void): void;
    close(code?: number, data?: string | Buffer): void;
    terminate(): void;
  }

  export = WebSocket;
}

declare module "hanzi" {
  interface RadicalMeaningResult {
    radical?: string;
    meaning?: string;
    pinyin?: string;
    strokes?: number;
  }

  interface DecomposeResult {
    character?: string;
    components1?: string[];
    components2?: string[];
    components3?: string[];
  }

  interface DefinitionEntry {
    traditional?: string;
    simplified?: string;
    pinyin?: string;
    definition?: string;
  }

  function start(): void;
  function decompose(character: string, typeOfDecomposition?: number): DecomposeResult;
  function getRadicalMeaning(radical: string): RadicalMeaningResult | undefined;
  function definitionLookup(word: string, script?: "s" | "t"): DefinitionEntry[] | undefined;
  function getExamples(character: string): any;
}
