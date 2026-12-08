import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DESIGN_RELEASE, PAGES, META } from '../shared/website-design';

const root = process.cwd();
const source = (name: string) => readFileSync(join(root, name), 'utf8');

test('Approved flagship renderer retains routes, six product cards and GitHub resources', () => {
  assert.equal(DESIGN_RELEASE, 'flagship-editorial-20261201');
  for (const route of ['/', '/services', '/services/managed-it-support', '/services/cybersecurity',
    '/services/cloud-backup', '/services/ai-automation', '/services/business-software',
    '/contact', '/faq', '/apps/hub', '/apps/tiquet', '/apps/pos']) {
    assert.ok(PAGES[route]?.includes('<'), 'Missing public design page: ' + route);
    assert.ok(META[route]?.[0]?.length > 8, 'Missing page metadata: ' + route);
  }
  assert.match(PAGES['/'], /Technology that/);
  assert.match(PAGES['/'], /From vision to value/);
  assert.match(PAGES['/'], /href="\/solutions"/);
  assert.match(META['/'][0], /^Digital Transformation & Managed ICT/);
  assert.match(PAGES['/'], /Illustration/);
  assert.match(PAGES['/'], /href="\/contact"/);
  const cards = [...PAGES['/'].matchAll(/class="flag-app-item" href="\/apps\/([^"]+)"/g)];
  assert.deepEqual(cards.map(c => c[1]), ['hub','tiquet','ffpro','pos','marketing','academy']);
  for (const key of cards.map(c=>c[1])) {
    assert.ok(existsSync(join(root,'public/brand/official/v1',key+'-192.png')));
  }
  assert.match(source('src/public-site.js'), /PAGES,META/);
  assert.match(source('src/public-site.js'), /initContact/);
  assert.match(source('server.ts'), /renderDesignPage/);
  assert.match(source('server.ts'), /\/api\/admin\/crm\/leads/);
  assert.match(source('server.ts'), /\/api\/admin\/hub-sso/);
  for (const name of ['src/components/HybridHomePage.tsx', 'src/components/OfferingPages.tsx',
    'src/data/siteOfferings.ts', 'public/faq-v79.html', 'public/guides/chatgpt-skills.html',
    'public/guides/chatgpt-task-automation.html']) {
    assert.ok(existsSync(join(root, name)), 'Preserved GitHub-only resource missing: ' + name);
  }
});

test('Services preserve approved Software and SaaS first and all flagship service categories', () => {
  const cards = [...PAGES['/services'].matchAll(/href="\/services\/([^"\/]+)"/g)];
  assert.deepEqual(cards.map(card=>card[1]), ['business-software','digital-transformation','managed-it-support','ai-automation','networks-voip','cybersecurity','cloud-backup','website-design']);
});
