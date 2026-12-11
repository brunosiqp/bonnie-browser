// The interface language: Portuguese menus and pages, and a choice in Settings that lasts.
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { launchApp, newProfileDir, removeDir, sleep, until } from './harness.mjs';

const flat = (items) => items.flatMap((item) => [item, ...flat(item.submenu ?? [])]);
const labels = (model) => flat(model).filter((item) => item.label).map((item) => item.label);

async function internalPage(app, page) {
  await app.cmd({ type: 'open-internal', page });
  const opened = await app.pageByUrl((url) => url.startsWith(`bonnie://${page}`));
  await until(() => opened.evaluate(() => Boolean(window.bonniePage)), { label: 'page bridge' });
  return opened;
}

const heading = (page) => until(() => page.locator('h1').first().innerText().catch(() => ''), { label: 'page heading' });

describe('interface language', () => {
  describe('BONNIE_LANG=pt-BR', () => {
    let app;
    const userData = newProfileDir();

    after(async () => {
      await app?.close();
      removeDir(userData);
    });

    test('the app menu is in Portuguese and keeps its keys', async () => {
      app = await launchApp({ userData, env: { BONNIE_LANG: 'pt-BR', BONNIE_PLATFORM: '0' } });
      assert.equal((await app.state()).locale, 'pt-BR');
      const model = await app.cmd({ type: 'app-menu-model' });
      assert.ok(Array.isArray(model), 'the menu model is given on a test profile');
      const shown = labels(model);
      for (const label of ['Nova aba', 'Nova janela privativa', 'Histórico', 'Favoritos', 'Senhas', 'Extensões', 'Localizar na página…', 'Ajustes', 'Sobre o Bonnie', 'Sair']) {
        assert.ok(shown.includes(label), `${label} is missing from ${JSON.stringify(shown)}`);
      }
      for (const english of ['New Tab', 'History', 'Settings', 'Quit']) assert.equal(shown.includes(english), false, english);
      const item = (label) => flat(model).find((entry) => entry.label === label);
      assert.equal(item('Nova aba').accelerator, 'CmdOrCtrl+T');
      assert.equal(item('Nova janela privativa').accelerator, 'CmdOrCtrl+Shift+N');
      assert.equal(item('Ajustes').accelerator, 'CmdOrCtrl+,');
      assert.equal(item('Aumentar').accelerator, 'CmdOrCtrl+Plus');
    });

    test('the browser chrome is in Portuguese', async () => {
      assert.equal(await app.ui.locator('.address-placeholder').innerText(), 'Pesquise ou digite o endereço de um site');
      assert.ok(await app.ui.locator('button[title="Nova aba"]').isVisible());
    });

    test('the start page is in Portuguese', async () => {
      const start = await app.pageByUrl((url) => url.startsWith('bonnie://newtab'));
      assert.equal(await heading(start), 'Boas-vindas ao Bonnie');
      await start.waitForSelector('text=Importar de outro navegador', { timeout: 10000 });
      await start.waitForSelector('text=Relatório de privacidade', { timeout: 10000 });
      await until(() => start.title().then((title) => title === 'Página inicial'), { label: 'page title' });
      assert.equal(await start.evaluate(() => document.documentElement.lang), 'pt-BR');
    });

    test('Settings is in Portuguese and says what waits for a restart', async () => {
      const settings = await internalPage(app, 'settings');
      assert.equal(await heading(settings), 'Ajustes');
      for (const text of ['Mecanismo de pesquisa', 'Idioma', 'Privacidade e segurança', 'Bloquear anúncios e rastreadores']) {
        await settings.waitForSelector(`text=${text}`, { timeout: 10000 });
      }
      const hint = await settings.locator('.setting', { has: settings.locator('#language') }).locator('.setting-hint').innerText();
      assert.match(hint, /Chromium/);
      assert.match(hint, /reiniciar/);
    });
  });

  describe('the choice in Settings', () => {
    let app;
    const userData = newProfileDir();
    // No language is forced here: the setting decides, as it does for a person.
    const env = { BONNIE_LANG: '', BONNIE_PLATFORM: '0' };
    const TITLES = { 'pt-BR': 'Ajustes', 'en-US': 'Settings' };
    const NEW_TAB = { 'pt-BR': 'Nova aba', 'en-US': 'New Tab' };

    after(async () => {
      await app?.close();
      removeDir(userData);
    });

    test('changes the interface at once and is kept across a restart', async () => {
      app = await launchApp({ userData, env });
      const before = (await app.state()).locale;
      assert.ok(before === 'pt-BR' || before === 'en-US', before);
      assert.equal((await app.state()).settings.language, 'system');
      // The other language than the one the system gave, so the change is visible on any machine.
      const wanted = before === 'pt-BR' ? 'en-US' : 'pt-BR';

      let settings = await internalPage(app, 'settings');
      assert.equal(await heading(settings), TITLES[before]);
      await settings.selectOption('#language', wanted);

      // At once: the page, the chrome and the menu, without loading anything again.
      await until(async () => (await heading(settings)) === TITLES[wanted], { label: 'settings in the new language' });
      await until(async () => (await app.state()).locale === wanted, { label: 'chrome in the new language' });
      await until(() => settings.title().then((title) => title === TITLES[wanted]), { label: 'page title in the new language' });
      assert.ok(labels(await app.cmd({ type: 'app-menu-model' })).includes(NEW_TAB[wanted]));
      assert.equal(await settings.inputValue('#language'), wanted);

      // The session and the settings are written a moment after a change.
      await sleep(2200);
      await app.close();
      app = await launchApp({ userData, env });
      const after = await app.state();
      assert.equal(after.settings.language, wanted);
      assert.equal(after.locale, wanted);
      assert.ok(labels(await app.cmd({ type: 'app-menu-model' })).includes(NEW_TAB[wanted]));
      settings = await internalPage(app, 'settings');
      assert.equal(await heading(settings), TITLES[wanted]);
      assert.equal(await settings.inputValue('#language'), wanted);

      // Back to the system: the language the app started in.
      await settings.selectOption('#language', 'system');
      await until(async () => (await app.state()).locale === before, { label: 'language of the system again' });
      await until(async () => (await heading(settings)) === TITLES[before], { label: 'settings in the language of the system' });
    });

    test('a language that is not offered is not stored', async () => {
      await app.cmd({ type: 'settings-set', patch: { language: 'xx-XX' } });
      assert.equal((await app.state()).settings.language, 'system');
    });
  });
});
