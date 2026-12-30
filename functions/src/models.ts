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
 * Gemini model ids used by Cloud Functions.
 *
 * functions/ is a separate TypeScript project and cannot import from src/,
 * so this mirrors REASONING_MODEL in src/services/gemini.ts. Keep them in
 * step; a drift test in functions/src/__tests__/models.test.ts asserts it.
 */

/**
 * Model for offline reasoning work: event extraction, engagement assessment,
 * question suggestion, gap analysis, memoir generation, transcript refinement.
 *
 * `gemini-helium` (Gemini 4 Flash class) since 2026-12-29 (#240), replacing
 * `gemini-3.8-flash`, which had replaced `gemini-3.1-pro-preview` on
 * 2026-09-19. Same 1,048,576-token input and 65,536-token output limits.
 * Price on the Gemini API: $1.50/1M in + $7.50/1M out, thinking tokens billed
 * as output (the same as 3.8 Flash from 2027-01-01).
 *
 * Helium accepts thinkingLevel MINIMAL to XHIGH and thinks hard by default, so
 * every caller sets a level: HIGH for analysis and memoir, LOW for chat-speed
 * calls. Never send a 2.5-style `thinkingBudget`.
 */
export const REASONING_MODEL = 'gemini-helium';
