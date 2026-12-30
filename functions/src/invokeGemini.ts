// Copyright 2026 Andrew Brook
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * invokeGemini — generic server-side proxy for `ai.models.generateContent`.
 *
 * The client no longer holds the Gemini API key; instead it POSTs the same
 * params shape (`{ model, contents, config }`) to this callable and gets the
 * response back. GEMINI_API_KEY lives only in Firebase Secret Manager.
 *
 * Request must come from a signed-in user. Each call is rate-limited so a
 * compromised account cannot rack up arbitrary bills. The model allow-list
 * keeps callers off very expensive tiers that aren't used in production.
 *
 * This is specifically for non-realtime text generation (event extraction,
 * engagement analysis, date normalization, transcript cleanup, ...). Live
 * API WebSocket sessions use `mintGeminiLiveToken` instead — see liveToken.ts.
 */

import { GoogleGenAI } from '@google/genai';
import { HttpsError, CallableRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { enforceRateLimit } from './rateLimit';
import { requireFamilyMember } from './membership';
import { ALLOWED_CONFIG_KEYS, sanitizeFunctionTools } from './brokerConfig';

export { ALLOWED_CONFIG_KEYS, sanitizeFunctionTools };

/**
 * Models the client is allowed to invoke through the proxy. Keep this tight
 * — any model in this list can be invoked with arbitrary params by any
 * signed-in user (subject to the rate limit), so only include what our
 * features actually need.
 */
const ALLOWED_MODELS = new Set<string>([
  // The single text model: REASONING_MODEL (see models.ts), also used for
  // KnowledgeCommon's date normalization (src/index.tsx). Replaced
  // gemini-3.8-flash and gemini-3.5-flash-lite on 2026-12-29 (#240); verified
  // with models.get on the Gemini API that day. Re-verify IDs against the
  // provider docs before adding any model here.
  'gemini-helium',
  // TRANSITIONAL, remove after 2027-01-05 (#240). Browser tabs opened before
  // the switch still run the old bundle (no forced reload) and send these ids
  // for post-session analysis and date normalization; refusing them would
  // drop that analysis. No current code sends them.
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  // NOT upgraded to gemini-embedding-2: the two embedding spaces are
  // incompatible, so switching invalidates every stored vector in
  // families/{familyId}/contextChunks and wikipedia_cache/. knowledge-common
  // also hardcodes this id client-side. Shutdown is 2028-05-14 — see #181.
  'gemini-embedding-001',
]);

/** Cap output tokens to bound the worst-case cost of a single call. */
const MAX_OUTPUT_TOKENS_CEILING = 32_768;

/**
 * Cap the serialized request `contents` size. The per-call rate limit bounds
 * how MANY calls a user makes, but not how large each one is — without this a
 * single call could ship a multi-megabyte prompt and run up input-token cost.
 * ~200k chars is roughly 50k tokens: generous for this app's largest real
 * prompt (a long transcript or full dossier) while blocking bulk abuse.
 */
const MAX_INPUT_CHARS = 200_000;

export interface InvokeGeminiRequest {
  model: string;
  contents: unknown;
  config?: Record<string, unknown>;
}

export interface InvokeGeminiResponse {
  /** Shorthand: response.text (the concatenation used by almost every caller). */
  text: string;
  /**
   * Candidates array passed through from the Gemini response. Includes the
   * parts (inlineData, functionCall, etc.) that some callers need but most
   * do not. Safe to JSON-serialise for text-only responses.
   */
  candidates: unknown;
  /** Prompt + response token counts for telemetry. */
  usageMetadata?: unknown;
}

export function buildInvokeGeminiHandler(deps: {
  apiKey: () => string;
}) {
  return async (request: CallableRequest): Promise<InvokeGeminiResponse> => {
    // Invitation-only: a signed-in account with no family may not use the key.
    const uid = await requireFamilyMember(request);
    await enforceRateLimit(uid, 'invokeGemini');

    const { model, contents, config } = (request.data ?? {}) as Partial<InvokeGeminiRequest>;
    if (typeof model !== 'string' || !model) {
      throw new HttpsError('invalid-argument', 'model is required.');
    }
    if (!ALLOWED_MODELS.has(model)) {
      throw new HttpsError('permission-denied', `Model ${model} is not allowed.`);
    }
    if (contents === undefined || contents === null) {
      throw new HttpsError('invalid-argument', 'contents is required.');
    }
    let contentsSize: number;
    try {
      contentsSize = JSON.stringify(contents).length;
    } catch {
      throw new HttpsError('invalid-argument', 'contents is not serializable.');
    }
    if (contentsSize > MAX_INPUT_CHARS) {
      throw new HttpsError(
        'invalid-argument',
        `contents is too large (${contentsSize} chars; limit ${MAX_INPUT_CHARS}).`,
      );
    }

    // SECURITY: copy ONLY allow-listed generation settings. Never spread the
    // client's config object. `config.httpOptions.baseUrl` is honoured per
    // request by @google/genai, and the SDK still attaches
    // `x-goog-api-key: <GEMINI_API_KEY>` to whatever host it names — so a
    // caller who could set it would be handed the production key. Reproduced
    // locally on 2026-11-15 with a dummy key and a loopback server. `tools` is
    // not on the list either: see sanitizeFunctionTools below.
    const safeConfig: Record<string, unknown> = {};
    if (config && typeof config === 'object' && !Array.isArray(config)) {
      for (const key of ALLOWED_CONFIG_KEYS) {
        if (Object.prototype.hasOwnProperty.call(config, key)) {
          safeConfig[key] = (config as Record<string, unknown>)[key];
        }
      }
    }
    if (typeof safeConfig.candidateCount === 'number' && safeConfig.candidateCount > 1) {
      safeConfig.candidateCount = 1;
    }
    // Function declarations only (written interviews need the interviewer's
    // tools). The caller's `tools` value is never forwarded: it is rebuilt.
    const safeTools = sanitizeFunctionTools((config as Record<string, unknown> | undefined)?.tools);
    if (safeTools) {
      if (JSON.stringify(safeTools).length + contentsSize > MAX_INPUT_CHARS) {
        throw new HttpsError('invalid-argument', 'contents plus tool declarations are too large.');
      }
      safeConfig.tools = safeTools;
    }
    if (
      typeof safeConfig.maxOutputTokens === 'number' &&
      safeConfig.maxOutputTokens > MAX_OUTPUT_TOKENS_CEILING
    ) {
      safeConfig.maxOutputTokens = MAX_OUTPUT_TOKENS_CEILING;
    }

    const apiKey = deps.apiKey();
    if (!apiKey) {
      throw new HttpsError('internal', 'GEMINI_API_KEY is not configured on this server.');
    }

    const ai = new GoogleGenAI({ apiKey });
    try {
      const response = await ai.models.generateContent({
        model,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        contents: contents as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: safeConfig as any,
      });
      return {
        text: response.text ?? '',
        candidates: response.candidates ?? [],
        usageMetadata: response.usageMetadata,
      };
    } catch (err: unknown) {
      logger.error('[invokeGemini] Gemini call failed', {
        uid,
        model,
        err: err instanceof Error ? err.message : String(err),
      });
      throw new HttpsError('internal', 'Gemini call failed.');
    }
  };
}
