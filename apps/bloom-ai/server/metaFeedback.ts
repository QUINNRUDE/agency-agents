// Sends Meta Lead Ads leads' pipeline progress back to Meta through the
// Conversions API for CRM, so Meta can find more people like the leads that
// book and buy (the ad set's "Conversion leads" performance goal).
//
// Every few minutes (and right after a pipeline change) we compare each Meta
// lead's deal stage with the last stage we reported. A new stage is sent as an
// event named after the stage ("Inspection booked"); a deal marked won or lost
// also sends "Won" / "Lost". Each lead's first event is "Lead". Meta only takes
// events from the last 7 days, so older changes are recorded but not sent.
import crypto from "node:crypto";
import { getSettings } from "./config.ts";
import { crm } from "./crm/index.ts";
import type { Opportunity } from "./crm/types.ts";
import { graph, MetaError, str, type Json } from "./meta.ts";
import { localDb, type FeedbackEvent, type MetaLead } from "./store.ts";

const WEEK_MS = 7 * 86_400_000;
const LEAD_EVENT_SOURCE = "Bloom AI";
const BATCH = 100;

interface Pending {
  event: FeedbackEvent;
  lead: MetaLead;
  commit: () => void;
}

export interface FeedbackStatus {
  enabled: boolean;
  ready: boolean;
  datasetId: string;
  missing: string[];
  sentTotal: number;
  lastRunAt: string;
  lastError: string;
  recent: FeedbackEvent[];
}

export function feedbackStatus(): FeedbackStatus {
  const s = getSettings();
  const f = localDb.read().metaFeedback;
  const missing = [!s.metaAccessToken && "Meta access token", !s.metaDatasetId && "dataset ID"].filter(Boolean) as string[];
  return {
    enabled: s.metaSendStages === "on",
    ready: s.metaSendStages === "on" && missing.length === 0,
    datasetId: s.metaDatasetId,
    missing,
    sentTotal: f.sentTotal,
    lastRunAt: f.lastRunAt,
    lastError: f.lastError,
    recent: f.log.slice(0, 25),
  };
}

const sha256 = (v: string) => crypto.createHash("sha256").update(v).digest("hex");

/** Email and phone, normalized and hashed the way Meta expects, to help match the lead. */
function hashedContact(lead: MetaLead): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const email = lead.email.trim().toLowerCase();
  if (email.includes("@")) out.em = [sha256(email)];
  let phone = lead.phone.replace(/\D/g, "");
  if (phone.length === 10) phone = `1${phone}`; // US numbers without a country code
  if (phone.length >= 11) out.ph = [sha256(phone)];
  return out;
}

/** Meta wants the lead ID as a number, but it's longer than JavaScript numbers can hold exactly. */
function eventsJson(batch: Pending[]): string {
  const data = batch.map(({ event, lead }) => ({
    event_name: event.eventName,
    event_time: Math.floor(Date.parse(event.eventTime) / 1000),
    event_id: `${event.leadId}:${event.eventName}`,
    action_source: "system_generated",
    user_data: { lead_id: event.leadId, ...hashedContact(lead) },
    custom_data: { event_source: "crm", lead_event_source: LEAD_EVENT_SOURCE },
  }));
  return JSON.stringify(data).replace(/"lead_id":"(\d+)"/g, '"lead_id":$1');
}

/** When the change happened, or now if that's older than Meta accepts. */
function eventTime(at: string | null | undefined, now: number): string | null {
  const t = at ? Date.parse(at) : NaN;
  if (Number.isNaN(t) || t > now) return new Date(now).toISOString();
  return now - t < WEEK_MS - 60_000 ? new Date(t).toISOString() : null;
}

const stateKey = (o: Opportunity) => `${o.stageId}|${o.status}`;

let running: Promise<{ sent: number }> | null = null;

/** Reports any new pipeline stages for Meta leads. Safe to call often; runs one at a time. */
export function runFeedback(): Promise<{ sent: number }> {
  running ??= doRun().finally(() => {
    running = null;
  });
  return running;
}

async function doRun(): Promise<{ sent: number }> {
  const s = getSettings();
  const datasetId = s.metaDatasetId.replace(/[^\d]/g, "");
  if (s.metaSendStages !== "on" || !datasetId || !s.metaAccessToken) return { sent: 0 };
  const now = Date.now();
  const state = localDb.read();
  const leads = state.metaLeads;
  if (!leads.length) {
    localDb.update((d) => {
      d.metaFeedback.lastRunAt = new Date(now).toISOString();
      d.metaFeedback.lastError = "";
    });
    return { sent: 0 };
  }

  // A contact can have more than one submission; the newest one stands for them.
  const byContact = new Map<string, MetaLead>();
  for (const l of leads) if (l.contactId && !byContact.has(l.contactId)) byContact.set(l.contactId, l);
  const fb = state.metaFeedback;
  const leadsSeen = new Set(fb.leadsSeen);
  const pending: Pending[] = [];
  const quietUpdates: (() => void)[] = []; // changes too old for Meta, recorded without sending
  const make = (lead: MetaLead, eventName: string, at: string, commit: () => void): Pending => ({
    lead,
    commit,
    event: { at: "", leadId: lead.leadId, contactId: lead.contactId, contactName: lead.name, eventName, eventTime: at, status: "sent" },
  });

  for (const lead of byContact.values()) {
    if (leadsSeen.has(lead.leadId)) continue;
    const at = eventTime(lead.createdAt, now);
    const mark = () => localDb.update((d) => void d.metaFeedback.leadsSeen.push(lead.leadId));
    if (at) pending.push(make(lead, "Lead", at, mark));
    else quietUpdates.push(mark);
  }

  const c = crm();
  const [pipelines, opps] = await Promise.all([c.listPipelines(), c.listOpportunities()]);
  const stageName = new Map(pipelines.flatMap((p) => p.stages.map((st) => [st.id, st.name.trim()] as const)));
  for (const o of opps) {
    const lead = o.contactId ? byContact.get(o.contactId) : undefined;
    if (!lead) continue;
    const key = stateKey(o);
    const prev = fb.stages[o.id];
    if (prev === key) continue;
    const [prevStage, prevStatus] = prev ? prev.split("|") : ["", ""];
    const at = eventTime(o.lastStageChangeAt ?? o.updatedAt, now);
    const record = () => localDb.update((d) => void (d.metaFeedback.stages[o.id] = key));
    if (!at) {
      quietUpdates.push(record);
      continue;
    }
    const names: string[] = [];
    const stage = (stageName.get(o.stageId) ?? "").slice(0, 50);
    if (o.stageId !== prevStage && stage) names.push(stage);
    const closed = o.status === "won" ? "Won" : o.status === "lost" ? "Lost" : "";
    if (closed && o.status !== prevStatus && !names.some((n) => n.toLowerCase() === closed.toLowerCase())) names.push(closed);
    if (!names.length) {
      quietUpdates.push(record);
      continue;
    }
    // Only the last event for this deal records the new state, so a failed send is retried in full.
    names.forEach((n, i) => pending.push(make(lead, n, at, i === names.length - 1 ? record : () => undefined)));
  }

  for (const u of quietUpdates) u();
  let sent = 0;
  try {
    for (let i = 0; i < pending.length; i += BATCH) {
      const batch = pending.slice(i, i + BATCH);
      const res = await graph<Json>(`${datasetId}/events`, { data: eventsJson(batch) }, { method: "POST" });
      const received = Number(res.events_received ?? batch.length);
      if (received < batch.length) throw new MetaError(`Meta accepted ${received} of ${batch.length} stage updates.`);
      const at = new Date().toISOString();
      for (const p of batch) p.commit();
      localDb.update((d) => {
        d.metaFeedback.log.unshift(...batch.map((p) => ({ ...p.event, at })).reverse());
        d.metaFeedback.log = d.metaFeedback.log.slice(0, 300);
        d.metaFeedback.sentTotal += batch.length;
      });
      sent += batch.length;
    }
    localDb.update((d) => {
      d.metaFeedback.lastRunAt = new Date().toISOString();
      d.metaFeedback.lastError = "";
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    localDb.update((d) => {
      d.metaFeedback.lastRunAt = new Date().toISOString();
      d.metaFeedback.lastError = message;
    });
    throw err;
  }
  return { sent };
}

/** Checks that the token can reach the dataset (Events Manager → the dataset's ID). */
export async function testDataset(datasetId: string, token?: string): Promise<string> {
  const id = datasetId.replace(/[^\d]/g, "");
  if (!id) throw new MetaError("Paste the dataset ID from Events Manager first.", 400);
  const d = await graph<Json>(id, { fields: "id,name" }, token ? { token } : {});
  return str(d.name) || id;
}

let nudgeTimer: NodeJS.Timeout | null = null;
/** Run soon after a CRM change, so a stage move reaches Meta within seconds. */
export function nudgeFeedback(delayMs = 4000): void {
  if (nudgeTimer) clearTimeout(nudgeTimer);
  nudgeTimer = setTimeout(() => void runFeedback().catch(() => undefined), delayMs);
  nudgeTimer.unref();
}

export function startFeedback(): void {
  setInterval(() => void runFeedback().catch(() => undefined), 3 * 60_000).unref();
}
