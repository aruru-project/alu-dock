import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { MAX_ATTACHMENT_LIST_ITEMS, type AttachmentDto } from "../core/instance-attachments.js";
import type { InstanceSnapshot } from "../core/instance-dto.js";
import { MEETING_NOTICE } from "../core/meeting.js";
import type { MeetingEntry } from "../core/meeting.js";
import { AttachmentUnavailableError, type AttachmentService } from "./attachment-service.js";
import { DockClient } from "./dock-client.js";

interface Transfer {
  users: number;
  client: DockClient;
  result: Promise<AttachmentDto>;
}

/** File IDs are local to a Machine. Only explicitly attached files travel.
 * Reuse the destination ID on later rounds and reads instead of sending
 * the same potentially large file for every seat and every invitation. */
export class MeetingFiles {
  private readonly inflight = new Map<string, Transfer>();
  private readonly receipts = new Map<string, AttachmentDto>();
  private closed = false;

  constructor(private readonly socketPath: string, private readonly storage?: AttachmentService) {}

  async resolve(ids: string[]): Promise<AttachmentDto[]> {
    if (!this.storage) throw new AttachmentUnavailableError();
    return this.storage.getMany(ids);
  }

  async provide(entries: MeetingEntry[], work: InstanceSnapshot, signal?: AbortSignal): Promise<void> {
    for (const entry of entries) {
      if (!entry.attachments) continue;
      const files: AttachmentDto[] = [];
      for (const file of entry.attachments) {
        signal?.throwIfAborted();
        if (this.closed) throw new AttachmentUnavailableError();
        const key = JSON.stringify([work.hostId, work.ownerHostEpoch, file.fileId]);
        try {
          files.push(this.receipts.get(key) ?? await this.transfer(key, file, work.id, signal));
        } catch {
          throw new Error(MEETING_NOTICE.attachments);
        }
      }
      entry.attachments = files;
    }
  }

  close(): void {
    this.closed = true;
    for (const item of this.inflight.values()) item.client.closeActiveConnections();
    this.inflight.clear();
    this.receipts.clear();
  }

  private transfer(key: string, file: AttachmentDto, instanceId: string, signal?: AbortSignal): Promise<AttachmentDto> {
    let current = this.inflight.get(key);
    if (!current) {
      const client = new DockClient({ socketPath: this.socketPath });
      const result = this.copy(client, key, file, instanceId);
      current = { client, users: 0, result };
      this.inflight.set(key, current);
      void result.finally(() => {
        if (this.inflight.get(key) === current) this.inflight.delete(key);
      }).catch(() => {});
    }
    const transfer = current;
    transfer.users++;
    const cancel = () => {
      if (--transfer.users === 0 && this.inflight.get(key) === transfer) {
        this.inflight.delete(key);
        transfer.client.closeActiveConnections();
      }
    };
    signal?.addEventListener("abort", cancel, { once: true });
    return transfer.result.finally(() => signal?.removeEventListener("abort", cancel));
  }

  private async copy(client: DockClient, key: string, file: AttachmentDto, instanceId: string): Promise<AttachmentDto> {
    const source = await this.storage?.accessAttachments(instanceId, { type: "resolve", fileId: file.fileId });
    if (source?.type !== "resolve" || source.attachment.sha256 !== file.sha256 || this.inflight.get(key)?.client !== client) {
      throw new AttachmentUnavailableError();
    }
    const stored = await client.uploadAttachment({ ...file, open: () => createReadStream(source.path) }, randomUUID(), instanceId);
    if (this.inflight.get(key)?.client === client) {
      // Cache one attachment listing's worth of receipts, not every file
      // ever discussed. Older entries can be recovered by uploading again.
      if (this.receipts.size >= MAX_ATTACHMENT_LIST_ITEMS) this.receipts.delete(this.receipts.keys().next().value!);
      this.receipts.set(key, stored.attachment);
    }
    return stored.attachment;
  }
}
