// The wire between the relay and the box: one JSON object per text message,
// its fields, its limits and the vendor's order.

import { z } from "zod";

/** Whether an operation acts for the machine itself: a person has no route yet, and a workspace is no chat. */
export function actsForTheMachine(kind: string): boolean {
  return /^(link|channel|route|workspace)\./.test(kind);
}

export const MAX_FRAME_BYTES = 256 * 1024;
export const SUPPORTED_VERSIONS = [1] as const;

const jsonObject = z.record(z.string(), z.unknown());
const ORDER_PATTERN = /^\d{1,40}(\.\d{1,40})*$/;

const helloSchema = z.object({
  t: z.literal("hello"),
  versions: z.array(z.number()),
  key_id: z.string(),
});

const challengeSchema = z.object({
  t: z.literal("challenge"),
  nonce: z.string(),
  copy: z.string(),
  version: z.number(),
});

const proofSchema = z.object({
  t: z.literal("proof"),
  signature: z.string(),
});

const readySchema = z.object({
  t: z.literal("ready"),
  copy: z.string(),
});

const eventSchema = z.object({
  t: z.literal("event"),
  id: z.string(),
  channel: z.string(),
  route: z.string(),
  vendor_id: z.string(),
  order: z.string().regex(ORDER_PATTERN),
  sent_at: z.number(),
  payload: jsonObject,
});

const ackSchema = z.object({
  t: z.literal("ack"),
  id: z.string(),
});

const opSchema = z.object({
  t: z.literal("op"),
  id: z.uuid(),
  route: z.string(),
  kind: z.string(),
  args: jsonObject,
});

const acceptedSchema = z.object({
  t: z.literal("accepted"),
  id: z.string(),
});

const doneErrorSchema = z.object({
  code: z.string(),
  retry_after_ms: z.number().optional(),
  message: z.string().optional(),
});

const doneSchema = z
  .object({
    t: z.literal("done"),
    id: z.string(),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: doneErrorSchema.optional(),
  })
  .superRefine((frame, context) => {
    if (frame.ok && frame.result === undefined) {
      context.addIssue({ code: "custom", path: ["result"], message: "missing field result" });
    }
    if (!frame.ok && frame.error === undefined) {
      context.addIssue({ code: "custom", path: ["error"], message: "missing field error" });
    }
  });

const closingSchema = z.object({
  t: z.literal("closing"),
});

const frameSchemas = {
  hello: helloSchema,
  challenge: challengeSchema,
  proof: proofSchema,
  ready: readySchema,
  event: eventSchema,
  ack: ackSchema,
  op: opSchema,
  accepted: acceptedSchema,
  done: doneSchema,
  closing: closingSchema,
};

export type HelloFrame = z.infer<typeof helloSchema>;
export type ChallengeFrame = z.infer<typeof challengeSchema>;
export type ProofFrame = z.infer<typeof proofSchema>;
export type ReadyFrame = z.infer<typeof readySchema>;
export type EventFrame = z.infer<typeof eventSchema>;
export type AckFrame = z.infer<typeof ackSchema>;
export type OpFrame = z.infer<typeof opSchema>;
export type AcceptedFrame = z.infer<typeof acceptedSchema>;
export type DoneError = z.infer<typeof doneErrorSchema>;
export type DoneFrame = z.infer<typeof doneSchema>;
export type ClosingFrame = z.infer<typeof closingSchema>;

export type Frame =
  | HelloFrame
  | ChallengeFrame
  | ProofFrame
  | ReadyFrame
  | EventFrame
  | AckFrame
  | OpFrame
  | AcceptedFrame
  | DoneFrame
  | ClosingFrame;

/** Encode a frame as one JSON text message. */
export function encode(frame: Frame): string {
  return JSON.stringify(frame);
}

/**
 * Decode one JSON text message. Errors name a field and never carry a value
 * from the input.
 */
export function decode(raw: string): Frame {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("invalid frame: not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("invalid frame: not an object");
  }

  const tag = z.object({ t: z.string() }).safeParse(value);
  if (!tag.success) throw new Error("invalid frame field: t");
  const t = tag.data.t;
  if (!Object.hasOwn(frameSchemas, t)) {
    throw new Error("invalid frame field: t");
  }

  const schema = frameSchemas[t as keyof typeof frameSchemas];
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path ?? [];
    const field = path.length > 0 ? path.map(String).join(".") : "frame";
    throw new Error(`invalid frame field: ${field}`);
  }
  return parsed.data as Frame;
}

/** Compare dot-separated decimal order strings as arbitrary-precision numbers. */
export function compareOrder(a: string, b: string): number {
  const left = a.split(".");
  const right = b.split(".");
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const l = BigInt(left[index] ?? "0");
    const r = BigInt(right[index] ?? "0");
    if (l < r) return -1;
    if (l > r) return 1;
  }
  return 0;
}
