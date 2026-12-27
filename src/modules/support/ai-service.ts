import type { AppConfig } from '../../config.js';
import type { DataStore } from '../../db/interface.js';
import type { GeoStore } from '../../infra/interface.js';
import type { DelayClassification, OrderRecord, OrderStatus } from '../../types/domain.js';
import {
  executeSupportTool,
  SUPPORT_TOOL_DEFINITIONS,
  type SupportToolName,
  type ToolCallTrace,
} from './tools.js';

export interface GroundingValidationResult {
  passed: boolean;
  fallback_used: boolean;
  violations: string[];
}

export interface SupportAnswerResult {
  order_id: string;
  question: string;
  answer: string;
  delay_classification: DelayClassification;
  facts: {
    status: string;
    payment_status: string;
    total: number;
    rider_assigned: boolean;
    rider_id: string | null;
    eta_seconds: number;
    phase: string;
    distance_remaining_km: number;
  };
  tool_calls: ToolCallTrace[];
  grounded: true;
  grounding_validation: GroundingValidationResult;
  provider: 'openai' | 'gemini' | 'deterministic-tools';
}

export type ExternalSynthesizer = (
  question: string,
  traces: ToolCallTrace[]
) => Promise<string | null>;

const ALL_STATUSES: OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
];

const SYSTEM_PROMPT = `You are Tomato Live's order support assistant.
CRITICAL RULES:
- You MUST call the provided tools to read real order state, live tracking/ETA, dispatch info, and delay classification.
- NEVER invent, guess, or contradict an order status, rider assignment, ETA, or delay reason.
- Only cite numbers and statuses returned verbatim by tool calls.
- Answer concisely, helpfully, and factually.`;

/**
 * Validates that an external LLM response does not contradict authoritative tool outputs
 * (order status, payment status, or ETA). Rejects hallucinated claims so the service falls
 * back to the deterministic grounded response.
 */
export function validateGrounding(
  candidateText: string,
  facts: SupportAnswerResult['facts']
): { passed: boolean; violations: string[] } {
  const violations: string[] = [];
  const lower = candidateText.toLowerCase();

  // 1. Detect contradicting order status assertions
  for (const status of ALL_STATUSES) {
    if (status === facts.status) continue;
    const token = status.replace('_', '[ _]');
    const affirmativeRegex = new RegExp(
      `\\b(?:is|has been|was|currently|now)\\s+(?:already\\s+)?${token.toLowerCase()}\\b`,
      'i'
    );
    const match = affirmativeRegex.exec(lower);
    if (match) {
      // Ignore clearly negated statements like "is not delivered" / "not yet accepted"
      const windowStart = Math.max(0, match.index - 20);
      const prefix = lower.slice(windowStart, match.index + match[0].length);
      if (!/\b(not|never|isn't|hasn't|wasn't|until|before|once|when)\b/.test(prefix)) {
        violations.push(
          `Contradicts authoritative status '${facts.status}' by claiming '${match[0]}'`
        );
      }
    }
  }

  // 2. Detect payment status contradiction (e.g. claiming paid when PENDING/FAILED)
  if (facts.payment_status !== 'PAID' && facts.payment_status !== 'REFUNDED') {
    if (
      /\b(payment (?:has )?succeeded|order is paid|payment (?:is )?complete(?:d)?)\b/i.test(
        lower
      ) &&
      !/\b(not|until|once|after|when|if|hasn't)\b[^.]{0,20}\b(paid|succeeded|complete)/i.test(lower)
    ) {
      violations.push(
        `Contradicts authoritative payment_status '${facts.payment_status}' by claiming payment succeeded`
      );
    }
  }

  // 3. Detect wildly drifting ETA minutes (allow ±5 min or ±50% tolerance)
  const expectedMin = Math.ceil(facts.eta_seconds / 60);
  const etaMatches = candidateText.matchAll(/\b(\d{1,3})\s*(?:min|mins|minutes)\b/gi);
  for (const m of etaMatches) {
    const claimedMin = Number(m[1]);
    if (!Number.isFinite(claimedMin)) continue;
    // Skip very small references like "in 2 minutes" if order is active unless far off
    const tolerance = Math.max(5, Math.ceil(expectedMin * 0.5));
    const nearEtaWord = /\b(eta|arriving|arrive|away|estimated|delivery|about|around)\b/i.test(
      candidateText.slice(Math.max(0, (m.index ?? 0) - 35), (m.index ?? 0) + m[0].length + 15)
    );
    if (nearEtaWord && Math.abs(claimedMin - expectedMin) > tolerance) {
      violations.push(
        `Claimed ETA '${claimedMin} min' drifts beyond tolerance from authoritative ETA '${expectedMin} min'`
      );
    }
  }

  return { passed: violations.length === 0, violations };
}

function composeDeterministicAnswer(
  question: string,
  statusRes: Record<string, unknown>,
  trackingRes: Record<string, unknown>,
  dispatchRes: Record<string, unknown>,
  delayRes: Record<string, unknown>
): string {
  const status = String(statusRes.status);
  const paymentStatus = String(statusRes.payment_status);
  const etaSeconds = Number(trackingRes.eta_seconds ?? 0);
  const etaMin = Math.ceil(etaSeconds / 60);
  const distKm = Number(trackingRes.distance_remaining_km ?? 0);
  const riderAssigned = Boolean(statusRes.rider_assigned);
  const category = String(delayRes.category);
  const evidence = (delayRes.evidence as string[] | undefined) ?? [];
  const lowerQ = question.toLowerCase();
  const askingWhyLate =
    lowerQ.includes('late') ||
    lowerQ.includes('delay') ||
    lowerQ.includes('slow') ||
    lowerQ.includes('why') ||
    lowerQ.includes('taking');

  const lines: string[] = [];

  if (status === 'DELIVERED') {
    lines.push(`Your order has been DELIVERED (at ${statusRes.delivered_at ?? 'completed'}).`);
  } else if (status === 'CANCELLED') {
    lines.push(
      `Your order was CANCELLED${statusRes.cancellation_reason ? ` (${statusRes.cancellation_reason})` : ''}.`
    );
  } else if (status === 'PLACED') {
    lines.push(
      `Your order is currently PLACED with payment status ${paymentStatus}. It will be accepted automatically once payment succeeds.`
    );
  } else if (status === 'ACCEPTED') {
    lines.push(
      `Your order is ACCEPTED and being prepared by the restaurant. Estimated ETA is ${etaMin} min (${etaSeconds}s, ${distKm} km).`
    );
  } else if (status === 'READY' && !riderAssigned) {
    lines.push(
      `Your order is READY for pickup and awaiting rider assignment (${dispatchRes.pending_offers} pending offer(s), ${dispatchRes.expired_offers} expired). Estimated ETA is ${etaMin} min (${etaSeconds}s).`
    );
  } else if (status === 'READY' && riderAssigned) {
    lines.push(
      `Your order is READY and assigned to rider ${statusRes.rider_id}, who is heading to the restaurant. Estimated ETA is ${etaMin} min (${etaSeconds}s, ${distKm} km remaining).`
    );
  } else if (status === 'PICKED_UP') {
    lines.push(
      `Your order has been PICKED_UP by rider ${statusRes.rider_id} and is on the way to you. Estimated ETA is ${etaMin} min (${etaSeconds}s, ${distKm} km remaining).`
    );
  }

  if (
    askingWhyLate ||
    (category !== 'ON_TIME' && status !== 'DELIVERED' && status !== 'CANCELLED')
  ) {
    if (category === 'ON_TIME') {
      lines.push(`Delay check: ON_TIME — no active delay detected. ${evidence.join('; ')}.`);
    } else {
      lines.push(`Delay reason: ${category}. Evidence: ${evidence.join('; ')}.`);
    }
  }

  return lines.join(' ');
}

export class SupportAiService {
  constructor(
    private readonly config: AppConfig,
    private readonly store: DataStore,
    private readonly geo: GeoStore,
    private readonly externalSynthesizer?: ExternalSynthesizer
  ) {}

  async answer(order: OrderRecord, question: string): Promise<SupportAnswerResult> {
    const toolDeps = { config: this.config, store: this.store, geo: this.geo };

    const traces: ToolCallTrace[] = [];
    const runTool = async (name: SupportToolName): Promise<Record<string, unknown>> => {
      const result = await executeSupportTool(name, order, toolDeps);
      traces.push({ tool: name, args: { order_id: order.id }, result });
      return result;
    };

    const statusRes = await runTool('get_order_status');
    const trackingRes = await runTool('get_order_tracking');
    const dispatchRes = await runTool('get_dispatch_info');
    const delayRes = await runTool('classify_delay_reason');

    const delayClassification: DelayClassification = {
      category: delayRes.category as DelayClassification['category'],
      severity: delayRes.severity as DelayClassification['severity'],
      evidence: (delayRes.evidence as string[]) ?? [],
      ops_recommendation: String(delayRes.ops_recommendation ?? ''),
    };

    const facts = {
      status: String(statusRes.status),
      payment_status: String(statusRes.payment_status),
      total: Number(statusRes.total),
      rider_assigned: Boolean(statusRes.rider_assigned),
      rider_id: (statusRes.rider_id as string | null) ?? null,
      eta_seconds: Number(trackingRes.eta_seconds ?? 0),
      phase: String(trackingRes.phase ?? 'PREPARING'),
      distance_remaining_km: Number(trackingRes.distance_remaining_km ?? 0),
    };

    let candidateText: string | null = null;
    let provider: SupportAnswerResult['provider'] = 'deterministic-tools';

    if (this.externalSynthesizer) {
      candidateText = await this.externalSynthesizer(question, traces);
      if (candidateText) provider = 'openai';
    } else if (this.config.OPENAI_API_KEY) {
      candidateText = await this.tryOpenAi(question, traces);
      if (candidateText) provider = 'openai';
    } else if (this.config.GEMINI_API_KEY) {
      candidateText = await this.tryGemini(question, traces);
      if (candidateText) provider = 'gemini';
    }

    const deterministicText = composeDeterministicAnswer(
      question,
      statusRes,
      trackingRes,
      dispatchRes,
      delayRes
    );

    let answerText = deterministicText;
    let groundingValidation: GroundingValidationResult = {
      passed: true,
      fallback_used: false,
      violations: [],
    };

    if (candidateText) {
      const check = validateGrounding(candidateText, facts);
      if (check.passed) {
        answerText = candidateText;
        groundingValidation = { passed: true, fallback_used: false, violations: [] };
      } else {
        // Reject hallucinated/contradicting external response and fall back to deterministic grounded answer
        answerText = deterministicText;
        provider = 'deterministic-tools';
        groundingValidation = {
          passed: false,
          fallback_used: true,
          violations: check.violations,
        };
      }
    }

    return {
      order_id: order.id,
      question,
      answer: answerText,
      delay_classification: delayClassification,
      facts,
      tool_calls: traces,
      grounded: true,
      grounding_validation: groundingValidation,
      provider,
    };
  }

  private async tryOpenAi(question: string, traces: ToolCallTrace[]): Promise<string | null> {
    try {
      const toolContext = JSON.stringify(traces.map((t) => ({ tool: t.tool, result: t.result })));
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model: this.config.OPENAI_MODEL,
          temperature: 0,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: `Question: ${question}\n\nAuthoritative Tool Outputs (${SUPPORT_TOOL_DEFINITIONS.map((d) => d.name).join(', ')}):\n${toolContext}`,
            },
          ],
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return json.choices?.[0]?.message?.content?.trim() || null;
    } catch {
      return null;
    }
  }

  private async tryGemini(question: string, traces: ToolCallTrace[]): Promise<string | null> {
    try {
      const toolContext = JSON.stringify(traces.map((t) => ({ tool: t.tool, result: t.result })));
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.config.GEMINI_MODEL}:generateContent?key=${this.config.GEMINI_API_KEY}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: `Question: ${question}\n\nAuthoritative Tool Outputs:\n${toolContext}`,
                },
              ],
            },
          ],
          generationConfig: { temperature: 0 },
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      return json.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
    } catch {
      return null;
    }
  }
}
