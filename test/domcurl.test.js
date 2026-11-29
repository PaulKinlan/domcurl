const test = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync, spawnSync} = require('node:child_process');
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
    launch: null,
    goto: null,
    waitForSelector: null,
    closed: false,
    headers: null,
    headersCalled: false,
    userAgent: null,
    viewport: null,
    browserCookies: null,
    pageCookies: null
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
    content: async () => (overrides && overrides.html) || '<html><body>ok</body></html>'
  };

  const mockBrowser = {
    newPage: async () => mockPage,
    close: async () => {
      calls.closed = true;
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

  const version = execFileSync(process.execPath, [path.join(repoRoot, 'index.js'), '--version'], {
    encoding: 'utf8'
  });
  assert.equal(version.trim(), pkg.version);
});

test('CLI validates --waituntil, --max-time, --trace, and --cookie arguments', () => {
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
});
