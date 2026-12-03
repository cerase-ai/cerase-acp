// The files an assistant offered through a Teams file consent card, kept until
// the person accepts or declines. The accept arrives as an invoke that carries
// only the offer's id, so the bytes wait here rather than in the chat service.
//
// An offer belongs to one assistant and one person, and only that pair may
// answer it: the invoke is otherwise a request from any allowed sender to
// upload a file offered to someone else. Offers expire after a day, and the
// bytes held together are bounded so a run of offers cannot grow the bridge's
// memory without limit; the oldest go first.

import { randomUUID } from "node:crypto";
import { fileLimitBytes } from "./file-limit.js";
import type { SupportedLang } from "./turn-meta.js";

const OFFER_LIFETIME_MS = 24 * 60 * 60 * 1000;
const HELD_LIMIT_MULTIPLE = 4;

export interface TeamsFileOffer {
  id: string;
  agentId: string;
  userId: string;
  name: string;
  bytes: Buffer;
  lang: SupportedLang;
  offeredAt: number;
}

/** What a caller has to say to offer a file. */
export interface TeamsFileOfferInput {
  agentId: string;
  userId: string;
  name: string;
  bytes: Buffer;
  lang: SupportedLang;
}

export class TeamsFileOffers {
  private readonly offers = new Map<string, TeamsFileOffer>();

  /** Holds the file and answers the id both answers of its consent card carry. */
  offer(input: TeamsFileOfferInput, now: number): string {
    this.purgeExpired(now);
    const id = randomUUID();
    this.offers.set(id, { id, ...input, offeredAt: now });
    this.trimHeldBytes();
    return id;
  }

  /**
   * Takes the offer `id` if it exists, belongs to this assistant and person,
   * and is younger than a day. Another person's attempt leaves it in place.
   */
  take(id: string, agentId: string, userId: string, now: number): TeamsFileOffer | undefined {
    this.purgeExpired(now);
    const offer = this.offers.get(id);
    if (offer === undefined) return undefined;
    if (offer.agentId !== agentId || offer.userId !== userId) return undefined;
    this.offers.delete(id);
    return offer;
  }

  /** Forgets an offer whose card could not be posted. */
  drop(id: string): void {
    this.offers.delete(id);
  }

  private purgeExpired(now: number): void {
    for (const [id, offer] of this.offers) {
      if (now - offer.offeredAt >= OFFER_LIFETIME_MS) this.offers.delete(id);
    }
  }

  private trimHeldBytes(): void {
    const cap = HELD_LIMIT_MULTIPLE * fileLimitBytes();
    let total = 0;
    for (const offer of this.offers.values()) total += offer.bytes.length;
    for (const [id, offer] of this.offers) {
      if (total <= cap) break;
      this.offers.delete(id);
      total -= offer.bytes.length;
    }
  }
}
