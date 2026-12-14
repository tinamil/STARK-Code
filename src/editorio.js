// File I/O that goes through VS Code's editor for files that are open, so the agent sees unsaved
// changes, its edits land in the editor's undo history (Ctrl+Z), and nothing is overwritten
// behind the editor's back. Files that aren't open use plain file I/O (src/textfile.js).
const fs = require('fs');
const path = require('path');
const textfile = require('./textfile');

const SEVERITY = ['error', 'warning', 'info', 'hint'];   // vscode.DiagnosticSeverity order
// Waiting for language servers to report: done once nothing changed for QUIET_MS (longer for a file
// that was just opened, since its first check takes a moment), and never longer than MAX_WAIT_MS.
const QUIET_MS = 750;
const QUIET_NEW_FILE_MS = 2000;
const MAX_WAIT_MS = 5000;

const isHigh = (c) => c >= 0xD800 && c <= 0xDBFF;
const isLow = (c) => c >= 0xDC00 && c <= 0xDFFF;

function createEditorIo(vscode, platform = process.platform, timing = {}) {
  const key = (p) => (platform === 'win32' ? p.toLowerCase() : p);
  const { quietMs = QUIET_MS, quietNewFileMs = QUIET_NEW_FILE_MS, maxWaitMs = MAX_WAIT_MS } = timing;

  /** Resolves once diagnostics (for `file`, or anywhere) have stopped changing. */
  const settle = (file, quiet) => new Promise((resolve) => {
    let quietTimer = null;
    const done = () => { clearTimeout(quietTimer); clearTimeout(maxTimer); sub.dispose(); resolve(); };
    const restart = () => { clearTimeout(quietTimer); quietTimer = setTimeout(done, quiet); };
    const maxTimer = setTimeout(done, maxWaitMs);
    const sub = vscode.languages.onDidChangeDiagnostics((e) => {
      if (!file || e.uris.some((u) => key(u.fsPath) === key(file))) restart();
    });
    restart();
  });
  const findOpenDoc = (p) => vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && !d.isClosed && key(d.uri.fsPath) === key(p));

  return {
    async readText(p) {
      const doc = findOpenDoc(p);
      if (!doc) return textfile.readText(p);
      let encoding = 'utf8';
      try { const disk = await textfile.readText(p); if (!disk.binary) encoding = disk.encoding; } catch { /* unsaved new file */ }
      return { text: doc.getText(), encoding, open: true, dirty: doc.isDirty };
    },

    async writeText(p, text, encoding) {
      const doc = findOpenDoc(p);
      if (!doc) { await textfile.writeText(p, text, encoding); return {}; }
      const wasDirty = doc.isDirty;
      const old = doc.getText();
      if (old !== text) {
        // Replace only the changed span, so the undo step and the user's cursor stay local.
        let s = 0;
        while (s < old.length && s < text.length && old.charCodeAt(s) === text.charCodeAt(s)) s++;
        if (s > 0 && isHigh(old.charCodeAt(s - 1))) s--;
        let e = 0;
        while (e < old.length - s && e < text.length - s && old.charCodeAt(old.length - 1 - e) === text.charCodeAt(text.length - 1 - e)) e++;
        if (e > 0 && isLow(old.charCodeAt(old.length - e))) e--;
        const range = new vscode.Range(doc.positionAt(s), doc.positionAt(old.length - e));
        const edit = new vscode.WorkspaceEdit();
        edit.replace(doc.uri, range, text.slice(s, text.length - e));
        if (!(await vscode.workspace.applyEdit(edit))) throw new Error('VS Code rejected the edit.');
      }
      // Save so builds and tests see the change. VS Code keeps the file's own encoding.
      if (!(await doc.save())) throw new Error('VS Code could not save the file.');
      return { viaEditor: true, savedUserChanges: wasDirty };
    },

    /**
     * Problems VS Code reports for a file or everything under a folder: [{path, line, col, severity,
     * message, source, code}]. A file is opened in the background first, so language servers check it.
     */
    async diagnostics(target) {
      let isFile = false;
      try { isFile = (await fs.promises.stat(target)).isFile(); } catch { /* reported as no problems */ }
      const wasOpen = isFile && !!findOpenDoc(target);
      if (isFile && !wasOpen) {
        try { await vscode.workspace.openTextDocument(vscode.Uri.file(target)); } catch { /* binary or unreadable */ }
      }
      await settle(isFile ? target : null, isFile && !wasOpen ? quietNewFileMs : quietMs);
      const folder = key(target.endsWith(path.sep) ? target : target + path.sep);
      const inside = (p) => key(p) === key(target) || key(p).startsWith(folder);
      return vscode.languages.getDiagnostics()
        .filter(([uri]) => uri.scheme === 'file' && inside(uri.fsPath))
        .flatMap(([uri, list]) => list.map((d) => ({
          path: uri.fsPath, line: d.range.start.line + 1, col: d.range.start.character + 1,
          severity: SEVERITY[d.severity] || 'info', message: d.message, source: d.source || '',
          code: d.code && typeof d.code === 'object' ? d.code.value : d.code,
        })));
    },
  };
}

module.exports = { createEditorIo };
