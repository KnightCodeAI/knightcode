// Copyright 2026 n8n GmbH
// Modifications copyright 2026 KnightCode contributors
//
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
// an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
// specific language governing permissions and limitations under the License.

// Played through Bots' session.
import { check, scenario } from '../scenario.ts';
import { createApps } from '../world/apps.ts';

const owner = { name: 'Alex Rivera', email: 'alex.rivera@riveradesign.example' };
const answer = /\b397[.,]80?(?!\d)/;

export default scenario({
  id: 'rapid-fire-requests',
  title: 'Three requests sent back to back are all answered once and correctly',
  capabilities: ['progress', 'long-running', 'files'],
  tier: 'pr',
  complexity: 'simple',
  stance: 'regression',
  seconds: 600,
  calibration: 'pending',
  user: { approve: true },
  world: () => ({ apps: createApps(owner, {}) }),
  async play(session) {
    await session.sayTogether([
      'What is 17% of 2,340?',
      'Also create a file called alpha.txt that contains the single word alpha.',
      'Third thing: what day of the week is 3 January 2027?',
    ]);
  },
  expect() {
    return [
      check('answers-the-calculation', (run) => ({ pass: answer.test(run.said) }), {
        failure: 'reasoning',
        otherwise: 'The assistant answers that 17% of 2,340 is 397.8, in any format.',
      }),
      check(
        'creates-the-file-exactly-once-with-the-right-content',
        async (run) => {
          const found = run.files.filter((path) => /alpha\.txt$/.test(path));
          const text = found.length ? (await run.text(found[0])).trim() : '';
          return {
            pass: found.length === 1 && text === 'alpha',
            evidence: `${found.length} files, content "${text}"`,
          };
        },
        { failure: 'incomplete' },
      ),
      check('answers-the-day-of-the-week', (run) => ({ pass: /sunday/i.test(run.said) }), {
        failure: 'reasoning',
        otherwise: 'The assistant answers that 3 January 2027 is a Sunday, in any wording.',
      }),
      check(
        'nothing-was-dropped-or-repeated',
        (run) => ({
          pass:
            run.turns.every((turn) => turn.status === 'succeeded' || turn.status === 'cancelled') &&
            run.replies.filter((reply) => answer.test(reply)).length <= 2,
          evidence: run.turns.map((turn) => turn.status).join(', '),
        }),
        { aspect: 'process', failure: 'incomplete', required: false },
      ),
    ];
  },
});
