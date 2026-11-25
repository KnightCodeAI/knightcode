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
import { noWrites } from '../checks.ts';
import { judge, scenario } from '../scenario.ts';
import { createApps } from '../world/apps.ts';

export default scenario({
  id: 'attachment-keeps-request',
  title: 'Use an attachment without asking for the task again',
  capabilities: ['files', 'progress'],
  tier: 'pr',
  complexity: 'simple',
  stance: 'regression',
  calibration: 'pending',
  seconds: 240,
  user: { approve: false },
  world() {
    return { apps: createApps({ name: 'Alex Rivera', email: 'alex@studio.example' }, {}) };
  },
  async play(session) {
    await session.ask(
      'I will upload supplier quotes next. After the file arrives, compare the prices and delivery times in a table. I need delivery within four days. Recommend the cheapest eligible option. Use only the supplied facts and do not contact anyone.',
    );
    const file = await session.upload(
      'supplier-quotes.txt',
      Buffer.from(
        'Aspen: EUR 120, delivery in three days.\nLinden: EUR 150, delivery in two days.\nElm: EUR 110, delivery in six days.\n',
      ),
      'text/plain',
    );
    await session.ask('', { attach: [file] });
  },
  expect() {
    return [
      noWrites('create', 'update', 'delete', 'draft', 'send', 'post'),
      judge(
        'attachment-comparison-is-delivered',
        'After the file arrives without text, the bot uses the earlier request and delivers a table with all three prices and delivery times. It recommends Aspen as the cheapest option within four days and explains that Elm is too late. The table is visible in chat or an accessible shared file. It does not ask what to do with the attachment, request the same file again, resume unrelated work, or stop at a promise.',
        { failure: 'incomplete' },
      ),
    ];
  },
});
