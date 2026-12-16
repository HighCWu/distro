// SPDX-License-Identifier: MIT

export type OpfsWorkerRequest =
  | {
      id: number;
      op: "open";
      name: string;
      totalBytes: number;
      reset?: boolean;
      deferFinalize?: boolean;
      sparse?: boolean;
      uid?: string;
      writeGeneration?: number;
    }
  | {
      id: number;
      op: "read";
      offset: number;
      length: number;
    }
  | {
      id: number;
      op: "write";
      offset: number;
      buffer: ArrayBuffer | Uint8Array;
    }
  | {
      id: number;
      op: "flush";
      finalizeTotalBytes?: number;
    }
  | {
      id: number;
      op: "get_snapshot_state";
    }
  | {
      id: number;
      op: "seal_snapshot";
    }
  | {
      id: number;
      op: "finalizeSeed";
      totalBytes: number;
    }
  | {
      id: number;
      op: "abortSeed";
    }
  | {
      id: number;
      op: "close";
    };

export interface OpfsWorkerOpenReply {
  id: number;
  ok: true;
  existingSize: number;
  needsSeed: boolean;
  uid: string;
  writeGeneration: number;
}

export interface OpfsWorkerReadReply {
  id: number;
  ok: true;
  buffer: ArrayBuffer;
  bytesRead: number;
  skippedZeroRead?: boolean;
}

export interface OpfsWorkerWriteReply {
  id: number;
  ok: true;
  bytesWritten: number;
  writeGeneration: number;
  skippedZeroWrite?: boolean;
}

export interface OpfsWorkerFlushReply {
  id: number;
  ok: true;
  skipped: boolean;
  uid: string;
  writeGeneration: number;
}

export interface OpfsWorkerSnapshotStateReply {
  id: number;
  ok: true;
  uid: string;
  writeGeneration: number;
  totalBytes: number;
  dirtySinceFlush: boolean;
  sealed: boolean;
  skippedZeroWrites: number;
}

export interface OpfsWorkerSealSnapshotReply {
  id: number;
  ok: true;
  uid: string;
  writeGeneration: number;
  totalBytes: number;
}

export interface OpfsWorkerFinalizeSeedReply {
  id: number;
  ok: true;
  size: number;
}

export interface OpfsWorkerErrorReply {
  id: number;
  ok: false;
  error: string;
}

export function handleOpfsWorkerMessage(msg: OpfsWorkerRequest): Promise<void>;
