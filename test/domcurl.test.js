const test = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync, spawn, spawnSync} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {PassThrough} = require('node:stream');

const pkg = require('../package.json');
const {Logger, ErrorLogger} = require('../libs/output.js');
const {domToMarkdown} = require('../libs/markdown.js');

const repoRoot = path.resolve(__dirname, '..');

function loadDomcurlWithMock(overrides) {
  const puppeteerPath = require.resolve('puppeteer');
  const domcurlPath = require.resolve('../libs/domcurl.js');
  const originalPuppeteer = require.cache[puppeteerPath];
  const originalDomcurl = require.cache[domcurlPath];

  const calls = {
    launch: null,
    connect: null,
    goto: null,
    waitForSelector: null,
    closed: false,
    disconnected: false,
    pageClosed: false,
    headers: null,
    headersCalled: false,
    userAgent: null,
    viewport: null,
    browserCookies: null,
    pageCookies: null,
    accessibilitySnapshotCalled: false,
    cdpSessionCreated: false,
    cdpSessionDetached: false,
    cdpCommands: [],
    evaluateCalled: false
  };

  const mockPage = {
    setUserAgent: async (ua) => {
      calls.userAgent = ua;
    },
    setViewport: async (vp) => {
      calls.viewport = vp;
    },
    setRequestInterception: async () => {},
    on: () => {},
    setCookie: async (...cookies) => {
      calls.pageCookies = cookies;
    },
    setExtraHTTPHeaders: async (h) => {
      calls.headersCalled = true;
      calls.headers = h;
    },
    tracing: {
      start: async () => {},
      stop: async () => {}
    },
    goto: async (url, opts) => {
      calls.goto = {url, opts};
      if (overrides && overrides.gotoError) {
        throw overrides.gotoError;
      }
      if (overrides && Object.prototype.hasOwnProperty.call(overrides, 'response')) {
        return overrides.response;
      }
      return {headers: () => ({'content-type': 'text/html'})};
    },
    waitForSelector: async (selector, opts) => {
      calls.waitForSelector = {selector, opts};
    },
    content: async () => (overrides && overrides.html) || '<html><body>ok</body></html>',
    evaluate: async (fn) => {
      calls.evaluateCalled = true;
      if (overrides && typeof overrides.onEvaluate === 'function') {
        return overrides.onEvaluate(fn);
      }
      return (overrides && overrides.markdown) || '# Ok';
    },
    close: async () => {
      calls.pageClosed = true;
      if (overrides && overrides.pageCloseError) {
        throw overrides.pageCloseError;
      }
    }
  };

  if (!overrides || overrides.noPageAccessibility !== true) {
    mockPage.accessibility = {
      snapshot: async () => {
        calls.accessibilitySnapshotCalled = true;
        return (overrides && overrides.axSnapshot) || {
          role: 'RootWebArea',
          name: 'Example',
          children: [{role: 'heading', name: 'Hello', level: 1}]
        };
      }
    };
  }

  if (overrides && overrides.cdpAXNodes) {
    mockPage.createCDPSession = async () => {
      calls.cdpSessionCreated = true;
      return {
        send: async (method) => {
          calls.cdpCommands.push(method);
          if (method === 'Accessibility.getFullAXTree') {
            return {nodes: overrides.cdpAXNodes};
          }
          return {};
        },
        detach: async () => {
          calls.cdpSessionDetached = true;
        }
      };
    };
  }

  const mockBrowser = {
    newPage: async () => {
      if (overrides && overrides.newPageError) {
        throw overrides.newPageError;
      }
      return mockPage;
    },
    close: async () => {
      calls.closed = true;
    },
    disconnect: async () => {
      calls.disconnected = true;
    }
  };
  if (!overrides || overrides.useLegacyPageCookie !== true) {
    mockBrowser.setCookie = async (...cookies) => {
      calls.browserCookies = cookies;
    };
  }

  require.cache[puppeteerPath] = {
    id: puppeteerPath,
    filename: puppeteerPath,
    loaded: true,
    exports: {
      launch: async (opts) => {
        calls.launch = opts;
        return mockBrowser;
      },
      connect: async (opts) => {
        calls.connect = opts;
        return mockBrowser;
      }
    }
  };
  delete require.cache[domcurlPath];

  const loaded = require('../libs/domcurl.js');
  return {
    domcurl: loaded,
    calls,
    restore: () => {
      if (originalPuppeteer) {
        require.cache[puppeteerPath] = originalPuppeteer;
      } else {
        delete require.cache[puppeteerPath];
      }
      if (originalDomcurl) {
        require.cache[domcurlPath] = originalDomcurl;
      } else {
        delete require.cache[domcurlPath];
      }
    }
  };
}

function makeText(value) {
  return {nodeType: 3, nodeValue: value, textContent: value};
}

function makeEl(tagName, attrs = {}, children = [], extra = {}) {
  const normalized = {};
  for (const [k, v] of Object.entries(attrs)) {
    normalized[k] = v;
  }
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    childNodes: children,
    hidden: Boolean(extra.hidden),
    style: extra.style || {},
    className: normalized.class || '',
    href: extra.href !== undefined ? extra.href : normalized.href,
    src: extra.src !== undefined ? extra.src : normalized.src,
    currentSrc: extra.currentSrc,
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(normalized, name) ?
      normalized[name] :
      null),
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(normalized, name),
    get textContent() {
      return children.map(c => (c.nodeType === 3 ? c.nodeValue : c.textContent || '')).join('');
    }
  };
  return el;
}

test('exports both default function and named { domcurl }', () => {
  const mod = loadDomcurlWithMock();
  try {
    assert.equal(typeof mod.domcurl, 'function');
    assert.equal(mod.domcurl.domcurl, mod.domcurl);
  } finally {
    mod.restore();
  }
});

test('domcurl accepts string URL, waits for selector, returns HTML, closes browser', async () => {
  const htmlBody = '<html><body><div id="ready">hi</div></body></html>';
  const mod = loadDomcurlWithMock({html: htmlBody});
  try {
    const out = new PassThrough();
    let logged = '';
    out.on('data', (chunk) => {
      logged += chunk.toString();
    });
    const logger = new Logger(out);
    const html = await mod.domcurl('https://example.com/test', {
      waitUntil: 'networkidle2',
      maxTime: 5000,
      waitSelector: '#ready',
      responseHeader: true,
      logger
    });
    assert.equal(html, '<html><body><div id="ready">hi</div></body></html>');
    assert.equal(mod.calls.goto.url, 'https://example.com/test');
    assert.equal(mod.calls.goto.opts.waitUntil, 'networkidle2');
    assert.deepEqual(mod.calls.waitForSelector, {
      selector: '#ready',
      opts: {timeout: 5000}
    });
    assert.equal(mod.calls.headersCalled, false);
    assert.equal(mod.calls.closed, true);
    assert.match(logged, /< content-type: text\/html/);
    assert.match(logged, /<div id="ready">hi<\/div>/);
  } finally {
    mod.restore();
  }
});

test('domcurl uses Puppeteer 25 userAgent, browser.setCookie, and launch options', async () => {
  const mod = loadDomcurlWithMock();
  try {
    await mod.domcurl('https://example.com/', {
      headers: {
        'User-Agent': 'CustomUA/1.0',
        'Accept-Language': 'en-US'
      },
      cookies: [{name: 'sid', value: '123', url: 'https://example.com/'}],
      headless: true,
      executablePath: '/usr/bin/chromium'
    });
    assert.deepEqual(mod.calls.userAgent, {userAgent: 'CustomUA/1.0'});
    assert.deepEqual(mod.calls.headers, {'Accept-Language': 'en-US'});
    assert.deepEqual(mod.calls.browserCookies, [
      {name: 'sid', value: '123', url: 'https://example.com/'}
    ]);
    assert.equal(mod.calls.pageCookies, null);
    assert.equal(mod.calls.launch.headless, true);
    assert.equal(mod.calls.launch.executablePath, '/usr/bin/chromium');
  } finally {
    mod.restore();
  }
});

test('domcurl merges safe default launch args without overriding caller flags', async () => {
  const mod = loadDomcurlWithMock();
  try {
    await mod.domcurl('https://example.com/');
    assert.deepEqual(mod.calls.launch.args, [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--mute-audio',
      '--use-mock-keychain',
      '--password-store=basic'
    ]);

    const callerArgs = ['--mute-audio', '--password-store=gnome-libsecret', '--window-size=800'];
    const snapshot = [...callerArgs];
    await mod.domcurl('https://example.com/', {args: callerArgs});
    assert.deepEqual(callerArgs, snapshot);
    assert.deepEqual(mod.calls.launch.args, [
      '--mute-audio',
      '--password-store=gnome-libsecret',
      '--window-size=800',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--use-mock-keychain'
    ]);
  } finally {
    mod.restore();
  }
});

test('domcurl attaches via --cdp-url ws:// and http://, closes only page, disconnects', async () => {
  const mod = loadDomcurlWithMock({html: '<html><body>attached</body></html>'});
  try {
    const htmlWs = await mod.domcurl('https://example.com/', {
      cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/abc'
    });
    assert.equal(htmlWs, '<html><body>attached</body></html>');
    assert.equal(mod.calls.launch, null);
    assert.deepEqual(mod.calls.connect, {
      browserWSEndpoint: 'ws://127.0.0.1:9222/devtools/browser/abc'
    });
    assert.equal(mod.calls.pageClosed, true);
    assert.equal(mod.calls.disconnected, true);
    assert.equal(mod.calls.closed, false);

    mod.calls.connect = null;
    mod.calls.pageClosed = false;
    mod.calls.disconnected = false;
    mod.calls.closed = false;

    await mod.domcurl('https://example.com/', {
      cdpUrl: 'http://127.0.0.1:9222'
    });
    assert.deepEqual(mod.calls.connect, {
      browserURL: 'http://127.0.0.1:9222'
    });
    assert.equal(mod.calls.pageClosed, true);
    assert.equal(mod.calls.disconnected, true);
    assert.equal(mod.calls.closed, false);
  } finally {
    mod.restore();
  }
});

test('domcurl attached cleanup disconnects on goto error and preserves primary error', async () => {
  const mod = loadDomcurlWithMock({
    gotoError: new Error('navigation boom'),
    pageCloseError: new Error('page close boom')
  });
  try {
    await assert.rejects(
      () => mod.domcurl('https://example.com/', {
        cdpUrl: 'wss://localhost:9222/devtools/browser/xyz',
        errorLogger: new ErrorLogger(new PassThrough())
      }),
      /navigation boom/
    );
    assert.equal(mod.calls.pageClosed, true);
    assert.equal(mod.calls.disconnected, true);
    assert.equal(mod.calls.closed, false);
  } finally {
    mod.restore();
  }
});

test('domcurl supports accessibilityTree via snapshot and CDP fallback', async () => {
  const mod = loadDomcurlWithMock({
    axSnapshot: {role: 'RootWebArea', name: 'Test Page', children: [{role: 'link', name: 'Go'}]}
  });
  try {
    const jsonOut = await mod.domcurl('https://example.com/', {accessibilityTree: true});
    assert.equal(mod.calls.accessibilitySnapshotCalled, true);
    assert.deepEqual(JSON.parse(jsonOut), {
      role: 'RootWebArea',
      name: 'Test Page',
      children: [{role: 'link', name: 'Go'}]
    });
  } finally {
    mod.restore();
  }

  const modFallback = loadDomcurlWithMock({
    noPageAccessibility: true,
    cdpAXNodes: [
      {
        nodeId: '1',
        role: {value: 'RootWebArea'},
        name: {value: 'CDP Page'},
        childIds: ['2', '3']
      },
      {
        nodeId: '2',
        parentId: '1',
        ignored: true,
        childIds: ['4']
      },
      {
        nodeId: '3',
        parentId: '1',
        role: {value: 'button'},
        name: {value: 'Submit'}
      },
      {
        nodeId: '4',
        parentId: '2',
        role: {value: 'heading'},
        name: {value: 'Inside Ignored'},
        properties: [{name: 'level', value: {value: 2}}]
      }
    ]
  });
  try {
    const jsonOut = await modFallback.domcurl('https://example.com/', {accessibilityTree: true});
    assert.equal(modFallback.calls.cdpSessionCreated, true);
    assert.equal(modFallback.calls.cdpSessionDetached, true);
    assert.deepEqual(modFallback.calls.cdpCommands, ['Accessibility.getFullAXTree']);
    assert.deepEqual(JSON.parse(jsonOut), {
      role: 'RootWebArea',
      name: 'CDP Page',
      children: [
        {role: 'heading', name: 'Inside Ignored', level: 2},
        {role: 'button', name: 'Submit'}
      ]
    });
  } finally {
    modFallback.restore();
  }
});

test('domcurl supports markdown output mode and rejects mutually exclusive modes', async () => {
  const mod = loadDomcurlWithMock({markdown: '# Heading\n\nBody text'});
  try {
    const md = await mod.domcurl('https://example.com/', {markdown: true});
    assert.equal(mod.calls.evaluateCalled, true);
    assert.equal(md, '# Heading\n\nBody text');

    await assert.rejects(
      () => mod.domcurl('https://example.com/', {accessibilityTree: true, markdown: true}),
      /mutually exclusive/
    );
    await assert.rejects(
      () => mod.domcurl('https://example.com/', {cdpUrl: 'ftp://example.com'}),
      /ws:, wss:, http:, or https:/
    );
  } finally {
    mod.restore();
  }
});

test('domToMarkdown converts DOM cleanly and skips scripts, styles, hidden nodes', () => {
  const hiddenCssNode = makeEl('p', {}, [makeText('CSS Hidden')]);
  const root = makeEl('body', {}, [
    makeEl('script', {}, [makeText('alert(1)')]),
    makeEl('style', {}, [makeText('body { color: red; }')]),
    makeEl('noscript', {}, [makeText('Enable JS')]),
    makeEl('div', {hidden: ''}, [makeText('Attr Hidden')], {hidden: true}),
    makeEl('div', {'aria-hidden': 'true'}, [makeText('Aria Hidden')]),
    hiddenCssNode,
    makeEl('h1', {}, [makeText('Main Heading')]),
    makeEl('p', {}, [
      makeText('Hello '),
      makeEl('strong', {}, [makeText('world')]),
      makeText(' and '),
      makeEl('a', {href: '/docs'}, [makeText('docs')], {href: 'https://example.com/docs'}),
      makeText(' plus '),
      makeEl('code', {}, [makeText('inline()')]),
      makeText('.')
    ]),
    makeEl('ul', {}, [
      makeEl('li', {}, [
        makeText('Item 1'),
        makeEl('ul', {}, [makeEl('li', {}, [makeText('Nested A')])])
      ]),
      makeEl('li', {}, [makeText('Item 2')])
    ]),
    makeEl('ol', {start: '3'}, [
      makeEl('li', {}, [makeText('Third')])
    ]),
    makeEl('blockquote', {}, [makeEl('p', {}, [makeText('Quoted line')])]),
    makeEl('pre', {}, [
      makeEl('code', {class: 'language-js'}, [makeText('const a = 1;\nconsole.log(a);')])
    ]),
    makeEl('p', {}, [
      makeEl('img', {src: 'https://example.com/a.png', alt: 'Diagram'})
    ])
  ]);

  const md = domToMarkdown(root, (el) => {
    if (el === hiddenCssNode) {
      return {display: 'none', visibility: 'visible'};
    }
    return {display: 'block', visibility: 'visible'};
  });

  assert.doesNotMatch(md, /alert\(1\)|color: red|Enable JS|Attr Hidden|Aria Hidden|CSS Hidden/);
  assert.match(md, /^# Main Heading/m);
  assert.match(
    md,
    /Hello \*\*world\*\* and \[docs\]\(https:\/\/example\.com\/docs\) plus `inline\(\)`\./
  );
  assert.match(md, /- Item 1\n {2}- Nested A\n- Item 2/);
  assert.match(md, /3\. Third/);
  assert.match(md, /> Quoted line/);
  assert.match(md, /```js\nconst a = 1;\nconsole\.log\(a\);\n```/);
  assert.match(md, /!\[Diagram\]\(https:\/\/example\.com\/a\.png\)/);
});

test('domcurl handles null goto response safely when responseHeader is enabled', async () => {
  const mod = loadDomcurlWithMock({response: null});
  try {
    const out = new PassThrough();
    let logged = '';
    out.on('data', (chunk) => {
      logged += chunk.toString();
    });
    const html = await mod.domcurl('https://example.com/', {
      responseHeader: true,
      logger: new Logger(out)
    });
    assert.equal(html, '<html><body>ok</body></html>');
    assert.equal(logged, '<html><body>ok</body></html>');
    assert.equal(mod.calls.closed, true);
  } finally {
    mod.restore();
  }
});

test('domcurl closes browser and rethrows on navigation error', async () => {
  const mod = loadDomcurlWithMock({gotoError: new Error('nav failed')});
  try {
    const errOut = new PassThrough();
    let errText = '';
    errOut.on('data', (chunk) => {
      errText += chunk.toString();
    });
    const errorLogger = new ErrorLogger(errOut);
    await assert.rejects(
      () => mod.domcurl('https://example.com/', {errorLogger}),
      /nav failed/
    );
    assert.equal(mod.calls.closed, true);
    assert.match(errText, /nav failed/);
  } finally {
    mod.restore();
  }
});

test('CLI supports --help and --version flags', () => {
  const help = execFileSync(process.execPath, [path.join(repoRoot, 'index.js'), '--help'], {
    encoding: 'utf8'
  });
  assert.match(help, /> domcurl \[url\]/);
  assert.match(help, /--cdp-url/);
  assert.match(help, /--accessibility-tree/);
  assert.match(help, /--markdown/);

  const version = execFileSync(process.execPath, [path.join(repoRoot, 'index.js'), '--version'], {
    encoding: 'utf8'
  });
  assert.equal(version.trim(), pkg.version);
});

test('CLI validates --waituntil, --max-time, --trace, --cookie, --cdp-url, modes', () => {
  const runCli = (args) => spawnSync(
    process.execPath,
    [path.join(repoRoot, 'index.js'), ...args],
    {encoding: 'utf8'}
  );

  const badWaitUntil = runCli(['--waituntil', 'networkidle1', 'https://example.com']);
  assert.equal(badWaitUntil.status, 1);
  assert.match(badWaitUntil.stderr, /networkidle2/);

  const badMaxTimeZero = runCli(['--max-time', '0', 'https://example.com']);
  assert.equal(badMaxTimeZero.status, 1);
  assert.match(badMaxTimeZero.stderr, /--max-time can only be a number greater than 0/);

  const badMaxTimeNaN = runCli(['--max-time', 'abc', 'https://example.com']);
  assert.equal(badMaxTimeNaN.status, 1);
  assert.match(badMaxTimeNaN.stderr, /--max-time can only be a number greater than 0/);

  const badTrace = runCli(['--trace', '--url', 'https://example.com']);
  assert.equal(badTrace.status, 1);
  assert.match(badTrace.stderr, /--trace must be a string/);

  const badCookie = runCli(['-b', 'not-a-valid-cookie', 'https://example.com']);
  assert.equal(badCookie.status, 1);
  assert.match(badCookie.stderr, /not a valid cookie string/);

  const missingCdpVal = runCli(['--cdp-url', '--url', 'https://example.com']);
  assert.equal(missingCdpVal.status, 1);
  assert.match(missingCdpVal.stderr, /--cdp-url must be a valid/);

  const badCdpScheme = runCli(['--cdp-url', 'ftp://127.0.0.1:9222', 'https://example.com']);
  assert.equal(badCdpScheme.status, 1);
  assert.match(badCdpScheme.stderr, /ws:, wss:, http:, or https:/);

  const exclusiveModes = runCli([
    '--accessibility-tree',
    '--markdown',
    'https://example.com'
  ]);
  assert.equal(exclusiveModes.status, 1);
  assert.match(exclusiveModes.stderr, /cannot be used together/);
});

test('real local Chromium: --cdp-url, --markdown, --accessibility-tree', async (t) => {
  const puppeteer = require('puppeteer');
  const execPath = await puppeteer.executablePath();
  if (!execPath || !fs.existsSync(execPath)) {
    t.skip('Local Chromium binary not available');
    return;
  }

  const domcurl = require('../libs/domcurl.js');
  const server = http.createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end(`<!doctype html>
<html>
  <head>
    <title>Integration Test</title>
    <style>.secret { display: none; }</style>
  </head>
  <body>
    <script>window.__ran = true;</script>
    <main>
      <h1>Agent Heading</h1>
      <p>Read the <a href="/guide">Guide</a>.</p>
      <div class="secret">Should not appear</div>
      <ul><li>Alpha</li><li>Beta</li></ul>
      <pre><code class="language-bash">echo hello</code></pre>
    </main>
  </body>
</html>`);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  const targetUrl = `http://127.0.0.1:${port}/`;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'domcurl-cdp-test-'));
  let chromeProc;

  try {
    chromeProc = spawn(execPath, [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--use-mock-keychain',
      '--password-store=basic',
      '--mute-audio',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank'
    ], {stdio: ['ignore', 'pipe', 'pipe']});

    const wsEndpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for DevTools URL')),
        10000);
      let stderrBuf = '';
      chromeProc.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString();
        const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      chromeProc.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early with code ${code}: ${stderrBuf}`));
      });
    });

    const parsedWs = new URL(wsEndpoint);
    const httpBase = `http://127.0.0.1:${parsedWs.port}`;

    const md = await domcurl(targetUrl, {
      cdpUrl: httpBase,
      markdown: true,
      waitUntil: 'load',
      maxTime: 10000
    });
    assert.match(md, /# Agent Heading/);
    assert.match(md, /\[Guide\]\(http:\/\/127\.0\.0\.1:\d+\/guide\)/);
    assert.match(md, /- Alpha\n- Beta/);
    assert.match(md, /```bash\necho hello\n```/);
    assert.doesNotMatch(md, /Should not appear/);
    assert.doesNotMatch(md, /__ran/);

    // Confirm external Chrome is still alive after --cdp-url run
    assert.equal(chromeProc.exitCode, null);

    const axJson = await domcurl(targetUrl, {
      cdpUrl: wsEndpoint,
      accessibilityTree: true,
      waitUntil: 'load',
      maxTime: 10000
    });
    const axTree = JSON.parse(axJson);
    assert.equal(axTree.role, 'RootWebArea');
    assert.ok(Array.isArray(axTree.children) && axTree.children.length > 0);
    assert.equal(chromeProc.exitCode, null);
  } finally {
    if (chromeProc && chromeProc.exitCode === null) {
      chromeProc.kill('SIGKILL');
      await new Promise((resolve) => chromeProc.once('exit', resolve));
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(userDataDir, {recursive: true, force: true});
  }
});
