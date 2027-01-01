import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, '..');

type ClickableElement = React.ReactElement<{ onClick?: () => void }>;

describe('RemoteToolPermissionRow and AsyncActionButton primitives', () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createServer({
      root: frontendRoot,
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: false },
      optimizeDeps: { noDiscovery: true },
      appType: 'custom',
    });
    const { loadLocaleCatalog } = await vite.ssrLoadModule('/src/i18n/locale.ts');
    await loadLocaleCatalog('en');
  });

  after(async () => {
    await vite?.close();
  });

  it('RemoteToolPermissionRow composes aria-labelledby from visible state span + titleId and renders SwitchTrack', async () => {
    const [{ I18nProvider }, { RemoteToolPermissionRow }] = await Promise.all([
      vite.ssrLoadModule('/src/i18n/index.ts'),
      vite.ssrLoadModule('/src/components/RemoteToolPermissionRow.tsx'),
    ]);

    const enabledHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(RemoteToolPermissionRow, {
          checked: true,
          onToggle: () => {},
          titleId: 'remote-input-title',
          descriptionId: 'remote-input-desc',
          'data-testid': 'remote-input-host-toggle',
        })
      )
    );

    const stateIdMatch = enabledHtml.match(/<span id="([^"]+)">Enabled<\/span>/);
    assert.ok(stateIdMatch, `Expected visible Enabled span with id in: ${enabledHtml}`);
    const stateId = stateIdMatch[1];

    assert.match(enabledHtml, /role="switch"/);
    assert.match(enabledHtml, /aria-checked="true"/);
    assert.ok(
      enabledHtml.includes(`aria-labelledby="${stateId} remote-input-title"`),
      `Expected aria-labelledby to reference state span and titleId in: ${enabledHtml}`
    );
    assert.ok(
      enabledHtml.includes('aria-describedby="remote-input-desc"'),
      'Expected aria-describedby to reference descriptionId'
    );
    assert.ok(
      enabledHtml.includes('data-testid="remote-input-host-toggle"'),
      'Expected data-testid to be preserved'
    );
    assert.ok(
      enabledHtml.includes('bg-[var(--switch-track-on-success)]'),
      'Expected SwitchTrack semantic on-success token'
    );
    assert.ok(
      enabledHtml.includes('rtl:-translate-x-3'),
      'Expected RTL-aware SwitchTrack thumb translation'
    );
    assert.equal(enabledHtml.includes('aria-label='), false, 'Must not override visible text with aria-label');

    const disabledStateHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(RemoteToolPermissionRow, {
          checked: false,
          onToggle: () => {},
          titleId: 'remote-input-title',
        })
      )
    );

    const offStateIdMatch = disabledStateHtml.match(/<span id="([^"]+)">Disabled<\/span>/);
    assert.ok(offStateIdMatch, `Expected visible Disabled span with id in: ${disabledStateHtml}`);
    assert.match(disabledStateHtml, /aria-checked="false"/);
    assert.ok(
      disabledStateHtml.includes(`aria-labelledby="${offStateIdMatch[1]} remote-input-title"`),
      'Expected aria-labelledby to reference Disabled state span and titleId'
    );
    assert.ok(
      disabledStateHtml.includes('bg-[var(--switch-track-off)]'),
      'Expected SwitchTrack semantic off token'
    );
  });

  it('RemoteToolPermissionRow preserves focus with aria-disabled/aria-busy when busy and suppresses clicks', async () => {
    const [{ I18nProvider }, { RemoteToolPermissionRow }] = await Promise.all([
      vite.ssrLoadModule('/src/i18n/index.ts'),
      vite.ssrLoadModule('/src/components/RemoteToolPermissionRow.tsx'),
    ]);

    const invokeAndRender = (props: Record<string, unknown>) => {
      let capturedOnClick: (() => void) | undefined;
      const Probe: React.FC = () => {
        const el = RemoteToolPermissionRow(props) as ClickableElement;
        capturedOnClick = el.props.onClick;
        return el;
      };
      const html = renderToStaticMarkup(
        React.createElement(I18nProvider, null, React.createElement(Probe))
      );
      return { html, capturedOnClick };
    };

    let toggleCount = 0;
    const idle = invokeAndRender({
      checked: false,
      onToggle: () => {
        toggleCount += 1;
      },
      titleId: 'card-title',
      busy: false,
      disabled: false,
    });
    assert.equal(/\sdisabled(?:=|\s|>)/.test(idle.html), false);
    assert.equal(idle.html.includes('aria-busy="true"'), false);
    idle.capturedOnClick?.();
    assert.equal(toggleCount, 1, 'Idle switch must invoke onToggle');

    const busy = invokeAndRender({
      checked: false,
      onToggle: () => {
        toggleCount += 1;
      },
      titleId: 'card-title',
      busy: true,
      disabled: false,
    });
    assert.equal(/\sdisabled(?:=|\s|>)/.test(busy.html), false, 'Busy switch must not set native disabled');
    assert.ok(busy.html.includes('aria-disabled="true"'), 'Busy switch must set aria-disabled="true"');
    assert.ok(busy.html.includes('aria-busy="true"'), 'Busy switch must set aria-busy="true"');
    busy.capturedOnClick?.();
    assert.equal(toggleCount, 1, 'Busy switch must suppress duplicate onToggle clicks');

    const permDisabled = invokeAndRender({
      checked: false,
      onToggle: () => {
        toggleCount += 1;
      },
      titleId: 'card-title',
      busy: false,
      disabled: true,
    });
    assert.ok(/\sdisabled(?:=""|\s|>)/.test(permDisabled.html), 'Permanently disabled switch must set native disabled');
    assert.equal(permDisabled.html.includes('aria-busy="true"'), false);
    permDisabled.capturedOnClick?.();
    assert.equal(toggleCount, 1, 'Disabled switch must suppress onToggle clicks');
  });

  it('AsyncActionButton swaps idle/busy content, keeps focus with aria-busy when busy, and suppresses clicks', async () => {
    const { AsyncActionButton } = await vite.ssrLoadModule(
      '/src/components/AsyncActionButton.tsx'
    );

    const idleIcon = React.createElement('span', { 'data-testid': 'idle-icon' });
    let clickCount = 0;

    const idleEl = AsyncActionButton({
      busy: false,
      disabled: false,
      busyLabel: 'Applying rules...',
      idleLabel: 'Apply Firewall Rules',
      icon: idleIcon,
      onClick: () => {
        clickCount += 1;
      },
      className: 'ab-btn ab-btn-primary h-7 px-2.5 text-[11px]',
      'data-testid': 'apply-firewall-btn',
    }) as ClickableElement;

    const idleHtml = renderToStaticMarkup(idleEl);
    assert.ok(idleHtml.includes('Apply Firewall Rules'));
    assert.ok(idleHtml.includes('data-testid="idle-icon"'));
    assert.ok(idleHtml.includes('focus-visible:ring-2'));
    assert.equal(/\sdisabled(?:=|\s|>)/.test(idleHtml), false);
    assert.equal(idleHtml.includes('aria-busy="true"'), false);
    idleEl.props.onClick?.();
    assert.equal(clickCount, 1, 'Idle AsyncActionButton must invoke onClick');

    const busyEl = AsyncActionButton({
      busy: true,
      disabled: false,
      busyLabel: 'Applying rules...',
      idleLabel: 'Apply Firewall Rules',
      icon: idleIcon,
      onClick: () => {
        clickCount += 1;
      },
      className: 'ab-btn ab-btn-primary h-7 px-2.5 text-[11px]',
      'data-testid': 'apply-firewall-btn',
    }) as ClickableElement;

    const busyHtml = renderToStaticMarkup(busyEl);
    assert.ok(busyHtml.includes('Applying rules...'));
    assert.ok(busyHtml.includes('animate-spin'), 'Busy AsyncActionButton must show spinner');
    assert.equal(/\sdisabled(?:=|\s|>)/.test(busyHtml), false, 'Busy AsyncActionButton must not set native disabled');
    assert.ok(busyHtml.includes('aria-disabled="true"'), 'Busy AsyncActionButton must set aria-disabled="true"');
    assert.ok(busyHtml.includes('aria-busy="true"'), 'Busy AsyncActionButton must set aria-busy="true"');
    busyEl.props.onClick?.();
    assert.equal(clickCount, 1, 'Busy AsyncActionButton must suppress clicks');

    const disabledEl = AsyncActionButton({
      busy: false,
      disabled: true,
      busyLabel: 'Applying rules...',
      idleLabel: 'Apply Firewall Rules',
      icon: idleIcon,
      onClick: () => {
        clickCount += 1;
      },
    }) as ClickableElement;

    const disabledHtml = renderToStaticMarkup(disabledEl);
    assert.ok(disabledHtml.includes('Apply Firewall Rules'));
    assert.ok(/\sdisabled(?:=""|\s|>)/.test(disabledHtml), 'Permanently disabled AsyncActionButton must set native disabled');
    assert.equal(disabledHtml.includes('aria-busy="true"'), false);
    disabledEl.props.onClick?.();
    assert.equal(clickCount, 1, 'Permanently disabled AsyncActionButton must suppress clicks');
  });
});
