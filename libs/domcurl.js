const {URL} = require('url');
const {Logger, ErrorLogger} = require('./output.js');
const {domToMarkdown} = require('./markdown.js');
const puppeteer = require('puppeteer');

const DEFAULT_LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--mute-audio',
  '--use-mock-keychain',
  '--password-store=basic'
];

const CDP_ALLOWED_PROTOCOLS = new Set(['ws:', 'wss:', 'http:', 'https:']);

const buildLaunchArgs = (userArgs) => {
  if (userArgs !== undefined && !Array.isArray(userArgs)) {
    throw new TypeError('Expected "args" option to be an array of strings');
  }
  const merged = [];
  const seenExact = new Set();
  const seenKeys = new Set();

  if (userArgs) {
    for (const arg of userArgs) {
      if (typeof arg !== 'string') {
        throw new TypeError('Expected each Chrome launch arg to be a string');
      }
      if (!seenExact.has(arg)) {
        seenExact.add(arg);
        merged.push(arg);
      }
      seenKeys.add(arg.split('=')[0]);
    }
  }

  for (const defaultArg of DEFAULT_LAUNCH_ARGS) {
    const key = defaultArg.split('=')[0];
    if (!seenKeys.has(key) && !seenExact.has(defaultArg)) {
      seenExact.add(defaultArg);
      seenKeys.add(key);
      merged.push(defaultArg);
    }
  }

  return merged;
};

const parseCdpUrl = (cdpUrl) => {
  if (typeof cdpUrl !== 'string' || cdpUrl.trim() === '') {
    throw new TypeError('--cdp-url must be a valid ws://, wss://, http://, or https:// URL');
  }
  const trimmed = cdpUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new TypeError('--cdp-url must be a valid ws://, wss://, http://, or https:// URL');
  }
  if (!CDP_ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new TypeError('--cdp-url must use ws:, wss:, http:, or https: scheme');
  }
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    return {browserWSEndpoint: trimmed};
  }
  return {browserURL: trimmed};
};

const buildAXTreeFromCDP = (nodes) => {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return null;
  }

  const byId = new Map();
  for (const node of nodes) {
    if (node && node.nodeId !== undefined) {
      byId.set(node.nodeId, node);
    }
  }

  const rootNode = nodes.find(n => !n.parentId) || nodes[0];
  const visited = new Set();

  const convert = (cdpNode) => {
    if (!cdpNode || visited.has(cdpNode.nodeId)) {
      return [];
    }
    visited.add(cdpNode.nodeId);

    const childNodes = [];
    for (const childId of cdpNode.childIds || []) {
      const child = byId.get(childId);
      if (child) {
        childNodes.push(...convert(child));
      }
    }

    if (cdpNode.ignored) {
      return childNodes;
    }

    const serialized = {
      role: (cdpNode.role && cdpNode.role.value) || 'unknown'
    };
    if (cdpNode.name && cdpNode.name.value !== undefined) {
      serialized.name = cdpNode.name.value;
    }
    if (cdpNode.value && cdpNode.value.value !== undefined) {
      serialized.value = cdpNode.value.value;
    }
    if (cdpNode.description && cdpNode.description.value !== undefined) {
      serialized.description = cdpNode.description.value;
    }
    if (Array.isArray(cdpNode.properties)) {
      for (const prop of cdpNode.properties) {
        if (prop && prop.name && prop.value && prop.value.value !== undefined) {
          serialized[prop.name] = prop.value.value;
        }
      }
    }
    if (childNodes.length > 0) {
      serialized.children = childNodes;
    }
    return [serialized];
  };

  const built = convert(rootNode);
  return built[0] || null;
};

const getAccessibilitySnapshot = async (page) => {
  if (page.accessibility && typeof page.accessibility.snapshot === 'function') {
    return await page.accessibility.snapshot();
  }
  if (typeof page.createCDPSession === 'function') {
    const client = await page.createCDPSession();
    try {
      const result = await client.send('Accessibility.getFullAXTree');
      return buildAXTreeFromCDP(result && result.nodes);
    } finally {
      if (typeof client.detach === 'function') {
        await client.detach();
      }
    }
  }
  throw new Error('Accessibility snapshot is not supported by this Puppeteer page');
};

const printHeaders = (headers, preamble, logger) => {
  const headersEntries = Object.entries(headers);
  for (const header of headersEntries) {
    logger.log(`${preamble} ${header[0]}: ${header[1]}`);
  }
};

const domcurl = async (url, options = {}) => {
  if (typeof url === 'string') {
    url = new URL(url);
  }
  if (options.accessibilityTree && options.markdown) {
    throw new TypeError('Options "accessibilityTree" and "markdown" are mutually exclusive');
  }

  const isAttached = options.cdpUrl !== undefined && options.cdpUrl !== null;
  const cdpConnectOptions = isAttached ? parseCdpUrl(options.cdpUrl) : null;

  const logger = options.logger || new Logger();
  const errorLogger = options.errorLogger || new ErrorLogger();
  let browser;
  let page;
  let primaryError;
  let hasPrimaryError = false;

  try {
    if (isAttached) {
      browser = await puppeteer.connect(cdpConnectOptions);
    } else {
      const launchOptions = {
        args: buildLaunchArgs(options.args),
      };
      if (options.headless !== undefined) {
        launchOptions.headless = options.headless;
      }
      if (options.executablePath) {
        launchOptions.executablePath = options.executablePath;
      }

      browser = await puppeteer.launch(launchOptions);
    }

    page = await browser.newPage();
    const headers = {};
    let userAgent = options.userAgent;

    if (options.referer) {
      headers['referer'] = options.referer;
    }

    if (options.headers) {
      for (const [key, value] of Object.entries(options.headers)) {
        if (key.toLowerCase() === 'user-agent') {
          if (!userAgent) {
            userAgent = value;
          }
        } else {
          headers[key] = value;
        }
      }
    }

    if (userAgent) {
      await page.setUserAgent({userAgent});
    }

    if (options.viewport) {
      await page.setViewport(options.viewport);
    }

    // Enable request interception if we need to change the method or add data
    if (options.method || options.data) {
      await page.setRequestInterception(true);

      page.on('request', interceptedRequest => {
        const requestUrl = interceptedRequest.url();
        const overrides = {};

        // Only modify the main request, not sub-resources
        if (requestUrl === url.href) {
          if (options.method) {
            overrides.method = options.method.toUpperCase();
          }

          if (options.data) {
            overrides.postData = options.data;
          }

          if (options.requestHeader) {
            const method = overrides.method || interceptedRequest.method();
            logger.log(`> ${method} ${url.pathname} `);
            logger.log(`> Host: ${url.host}`);
            printHeaders(interceptedRequest.headers(), '>', logger);
          }

          interceptedRequest.continue(overrides);
        } else {
          interceptedRequest.continue();
        }
      });
    } else {
      page.on('request', request => {
        if (request.url() === url.href && options.requestHeader) {
          logger.log(`> ${request.method()} ${url.pathname} `);
          logger.log(`> Host: ${url.host}`);
          printHeaders(request.headers(), '>', logger);
        }
      });
    }

    if (options.cookies) {
      if (typeof browser.setCookie === 'function') {
        await browser.setCookie(...options.cookies);
      } else {
        await page.setCookie(...options.cookies);
      }
    }

    // Set content-type header if sending data and not already set
    if (options.data) {
      const hasContentType = Object.keys(headers).some(
        key => key.toLowerCase() === 'content-type'
      );
      if (!hasContentType) {
        headers['content-type'] = 'application/x-www-form-urlencoded';
      }
    }

    if (Object.keys(headers).length > 0) {
      await page.setExtraHTTPHeaders(headers);
    }

    if (options.trace) {
      await page.tracing.start({path: options.trace, screenshots: true});
    }

    const response = await page.goto(url.href, {
      timeout: options.maxTime,
      waitUntil: options.waitUntil
    });

    if (options.waitSelector) {
      await page.waitForSelector(options.waitSelector, {
        timeout: options.maxTime
      });
    }

    if (options.trace) {
      await page.tracing.stop();
    }

    if (options.responseHeader && response) {
      printHeaders(response.headers(), '<', logger);
    }

    let output;
    if (options.accessibilityTree) {
      const snapshot = await getAccessibilitySnapshot(page);
      output = JSON.stringify(snapshot, null, 2);
    } else if (options.markdown) {
      output = await page.evaluate(domToMarkdown);
    } else {
      output = await page.content();
    }

    if (options.logger) {
      logger.log(output);
    }

    return output;
  } catch (err) {
    primaryError = err;
    hasPrimaryError = true;
    if (options.errorLogger) {
      errorLogger.log(err);
    }
  } finally {
    if (isAttached) {
      if (page && typeof page.close === 'function') {
        try {
          await page.close();
        } catch (closeErr) {
          if (!hasPrimaryError) {
            primaryError = closeErr;
            hasPrimaryError = true;
            if (options.errorLogger) {
              errorLogger.log(closeErr);
            }
          }
        }
      }
      if (browser && typeof browser.disconnect === 'function') {
        try {
          await browser.disconnect();
        } catch (disconnectErr) {
          if (!hasPrimaryError) {
            primaryError = disconnectErr;
            hasPrimaryError = true;
            if (options.errorLogger) {
              errorLogger.log(disconnectErr);
            }
          }
        }
      }
    } else if (browser && typeof browser.close === 'function') {
      try {
        await browser.close();
      } catch (closeErr) {
        if (!hasPrimaryError) {
          primaryError = closeErr;
          hasPrimaryError = true;
          if (options.errorLogger) {
            errorLogger.log(closeErr);
          }
        }
      }
    }
  }

  if (hasPrimaryError) {
    throw primaryError;
  }
};

module.exports = domcurl;
module.exports.domcurl = domcurl;
module.exports.DEFAULT_LAUNCH_ARGS = DEFAULT_LAUNCH_ARGS;
module.exports.buildLaunchArgs = buildLaunchArgs;
module.exports.parseCdpUrl = parseCdpUrl;
module.exports.buildAXTreeFromCDP = buildAXTreeFromCDP;
