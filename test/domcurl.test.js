const test = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const path = require('node:path');
const {PassThrough} = require('node:stream');

const pkg = require('../package.json');
const {Logger, ErrorLogger} = require('../libs/output.js');

const repoRoot = path.resolve(__dirname, '..');

function loadDomcurlWithMock(overrides) {
  const puppeteerPath = require.resolve('puppeteer');
  const domcurlPath = require.resolve('../libs/domcurl.js');
  const originalPuppeteer = require.cache[puppeteerPath];
  const originalDomcurl = require.cache[domcurlPath];

  const calls = {
    goto: null,
    waitForSelector: null,
    closed: false,
    headers: null,
    userAgent: null,
    viewport: null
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
    setCookie: async () => {},
    setExtraHTTPHeaders: async (h) => {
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
      return {headers: () => ({'content-type': 'text/html'})};
    },
    waitForSelector: async (selector, opts) => {
      calls.waitForSelector = {selector, opts};
    },
    content: async () => (overrides && overrides.html) || '<html><body>ok</body></html>'
  };

  const mockBrowser = {
    newPage: async () => mockPage,
    close: async () => {
      calls.closed = true;
    }
  };

  require.cache[puppeteerPath] = {
    id: puppeteerPath,
    filename: puppeteerPath,
    loaded: true,
    exports: {
      launch: async () => mockBrowser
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
      waitUntil: 'networkidle0',
      maxTime: 5000,
      waitSelector: '#ready',
      responseHeader: true,
      logger
    });
    assert.equal(html, '<html><body><div id="ready">hi</div></body></html>');
    assert.equal(mod.calls.goto.url.href, 'https://example.com/test');
    assert.deepEqual(mod.calls.waitForSelector, {
      selector: '#ready',
      opts: {timeout: 5000}
    });
    assert.equal(mod.calls.closed, true);
    assert.match(logged, /< content-type: text\/html/);
    assert.match(logged, /<div id="ready">hi<\/div>/);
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

  const version = execFileSync(process.execPath, [path.join(repoRoot, 'index.js'), '--version'], {
    encoding: 'utf8'
  });
  assert.equal(version.trim(), pkg.version);
});
