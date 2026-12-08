// Minimal Electron host exposing a remote debugging port, used to probe CDP client compatibility.
const { app, BaseWindow, WebContentsView } = require('electron');
const port = process.env.SPIKE_PORT || '9333';
app.commandLine.appendSwitch('remote-debugging-port', port);
app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
app.setPath('userData', require('node:path').join(require('node:os').tmpdir(), 'bonnie-spike-' + port));
app.whenReady().then(() => {
  const win = new BaseWindow({ width: 1000, height: 700, show: process.env.SPIKE_SHOW === '1', backgroundMaterial: 'mica' });
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true } });
  win.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
  view.webContents.loadURL('data:text/html,<title>spike</title><h1 id=t>hello</h1><input id=i>');
  console.log('READY ' + port);
});
app.on('window-all-closed', () => app.quit());