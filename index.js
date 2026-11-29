#!/usr/bin/env node

/**
 * Copyright 2017 Google Inc. All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

const minimist = require('minimist');
const process = require('process');
const fs = require('fs');
const {URL} = require('url');
const {Logger, ErrorLogger} = require('./libs').output;
const {domcurl, parseCdpUrl} = require('./libs').domcurl;

const args = minimist(process.argv.slice(2), {
  boolean: ['help', 'version', 'verbose', 'accessibility-tree', 'markdown'],
  alias: {
    h: 'help',
    m: 'max-time',
    v: 'verbose',
    A: 'user-agent',
    H: 'header',
    e: 'referer',
    b: 'cookie',
    o: 'output',
    X: 'request',
    d: 'data',
    V: 'viewport',
    w: 'wait-selector'
  },
  default: {
    'waituntil': 'networkidle0',
    'max-time': 30
  }
});

const HELP_TEXT = `> domcurl [url]

Fetch a URL with headless Chrome and output the rendered DOM, Markdown, or accessibility tree.

Options:
  --url <url>                   Target URL (or pass as positional argument)
  -o, --output <file>           Write output to <file> instead of stdout
  --stderr <file|->             Redirect stderr to <file>, or '-' for stdout
  -v, --verbose                 Print request and response headers
  -A, --user-agent <ua>         Override User-Agent header
  -H, --header <name:value>     Add a custom request header (repeatable)
  -e, --referer <url>           Set Referer URL
  -b, --cookie <cookie>         Set cookie string (repeatable)
  -X, --request <method>        Specify HTTP method (e.g. GET, POST, PUT)
  -d, --data <data>             Send request body data
  -m, --max-time <seconds>      Navigation timeout in seconds (default: 30)
  --waituntil <event>           Wait until event: load, domcontentloaded,
                                networkidle0 (default), networkidle2
  -w, --wait-selector <css>     Wait for CSS selector before capturing output
  -V, --viewport <WxH>          Set viewport size (e.g. 1920x1080)
  --trace <file>                Save Chrome DevTools trace JSON to <file>
  --cdp-url <ws|http>           Attach to an existing Chrome DevTools endpoint
                                (ws://, wss://, http://, or https://)
  --accessibility-tree          Output JSON accessibility snapshot of the page
  --markdown                    Output rendered DOM converted to Markdown
  -h, --help                    Show this help message
  --version                     Show version number
`;

const logger = new Logger();
const errorLogger = new ErrorLogger();
const waitUntilValues = ['load', 'domcontentloaded', 'networkidle0', 'networkidle2'];
let trace;
let url;
let referer;

if (args['output'] && args['output'].length > 0) {
  logger.stream = fs.createWriteStream(args['output']);
} else if (args['output'] === true) {
  errorLogger.log(`--output must be a filename if argument is present`);
  process.exitCode = 1;
  return;
}

if (args['stderr']) {
  let stderrValue = args['stderr'];

  // If multiple --stderr options are provided, use the last one
  if (Array.isArray(stderrValue)) {
    stderrValue = stderrValue[stderrValue.length - 1];
  }

  if (stderrValue === '-') {
    errorLogger.stream = process.stdout;
  } else if (stderrValue === true) {
    // Check if the last '--stderr' in argv is followed by '-'
    const argv = process.argv;
    let lastStderrIndex = -1;
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--stderr') {
        lastStderrIndex = i;
      }
    }
    if (lastStderrIndex !== -1 && argv[lastStderrIndex + 1] === '-') {
      errorLogger.stream = process.stdout;
    } else {
      errorLogger.log(`--stderr must be a filename if argument is present`);
      process.exitCode = 1;
      return;
    }
  } else if (typeof stderrValue === 'string' && stderrValue.length > 0) {
    errorLogger.stream = fs.createWriteStream(stderrValue);
  } else {
    errorLogger.log(`--stderr must be a filename if argument is present`);
    process.exitCode = 1;
    return;
  }
}

if (args['h']) {
  logger.log(HELP_TEXT);
  process.exitCode = 0;
  return;
}

if (args['version']) {
  const packageInfo = require('./package.json');
  logger.log(packageInfo.version);
  process.exitCode = 0;
  return;
}

if (waitUntilValues.indexOf(args['waituntil']) == -1) {
  errorLogger.log(`--waituntil can only be one of: ${waitUntilValues.join(', ')}`);
  process.exitCode = 1;
  return;
}

if (args['trace'] !== undefined) {
  if (typeof args['trace'] === 'string' && args['trace'].length > 0) {
    trace = args['trace'];
  } else {
    errorLogger.log(`--trace must be a string`);
    process.exitCode = 1;
    return;
  }
}

const maxTimeSeconds = Number(args['max-time']);
if (!Number.isFinite(maxTimeSeconds) || maxTimeSeconds <= 0) {
  errorLogger.log(`--max-time can only be a number greater than 0`);
  process.exitCode = 1;
  return;
}

const accessibilityTree = Boolean(args['accessibility-tree']);
const markdown = Boolean(args['markdown']);
if (accessibilityTree && markdown) {
  errorLogger.log('--accessibility-tree and --markdown cannot be used together');
  process.exitCode = 1;
  return;
}

let cdpUrl;
if (args['cdp-url'] !== undefined) {
  try {
    parseCdpUrl(args['cdp-url']);
    cdpUrl = args['cdp-url'].trim();
  } catch (err) {
    errorLogger.log(err.message);
    process.exitCode = 1;
    return;
  }
}

try {
  url = new URL(args['url'] || args['_'][0]);
} catch (err) {
  errorLogger.log(`--url or default value is not a valid URL`);
  process.exitCode = 1;
  return;
}

try {
  if (args['e']) {
    referer = new URL(args['e']).href;
  }
} catch (err) {
  errorLogger.log(`-e --referer is not a valid URL`);
  process.exitCode = 1;
  return;
}

let viewport;
if (args['viewport']) {
  const viewportPattern = /^(\d+)x(\d+)$/;
  const match = args['viewport'].match(viewportPattern);

  if (match) {
    const width = parseInt(match[1], 10);
    const height = parseInt(match[2], 10);

    // Validate reasonable viewport dimensions
    if (width < 1 || height < 1 || width > 7680 || height > 4320) {
      errorLogger.log(
        `-V --viewport dimensions must be between 1-7680 (width) and 1-4320 (height)`
      );
      process.exitCode = 1;
      return;
    }

    viewport = {
      width,
      height
    };
  } else {
    errorLogger.log(`-V --viewport must be in format WIDTHxHEIGHT (e.g., 1920x1080)`);
    process.exitCode = 1;
    return;
  }
}

const generateRequestHeaders = (headers) => {
  if (headers) {
    const requestDict = {};
    const headerList = Array.isArray(headers) ? headers : [headers];

    headerList.forEach(header => {
      if (typeof header !== 'string') return;
      const i = header.indexOf(':');
      if (i === -1) return;
      const headerName = header.slice(0, i).trim();
      const headerValue = header.slice(i + 1).trim();
      if (headerName.length > 0) {
        requestDict[headerName] = headerValue;
      }
    });
    return requestDict;
  }

  return;
};

const generateCookiesHeaders = (cookieStrings, url) => {
  const parseCookieString = cookieString => {
    const core = cookieString.match(/^([^=]+?)=([^;]+)(.*)/);
    if (!core) {
      throw new Error(`Invalid cookie string: ${cookieString}`);
    }
    const headerName = core[1].trim();
    const headerValue = core[2].trim();
    const rest = core[3];
    const cookie = {
      name: headerName,
      value: headerValue
    };

    if (rest) {
      const path = rest.match(/;\s*Path=([^;]+)/i);
      const domain = rest.match(/;\s*Domain=([^;]+)/i);
      const secure = rest.match(/;\s*Secure(?=\s*;|$)/i);
      const httpOnly = rest.match(/;\s*HttpOnly(?=\s*;|$)/i);
      const sameSite = rest.match(/;\s*SameSite=(Lax|Strict|None)(?=\s*;|$)/i);
      const expires = rest.match(/;\s*Expires=(\d+)/i);

      if (domain) {
        cookie.domain = domain[1].trim();
      } else {
        cookie.url = url;
      }

      if (expires) {
        cookie.expires = Number(expires[1]);
      } else {
        cookie.session = true;
      }

      cookie.httpOnly = (!!httpOnly);
      cookie.secure = (!!secure);

      if (path) cookie.path = path[1].trim();
      if (sameSite) cookie.sameSite = sameSite[1];
    } else {
      cookie.url = url;
      cookie.session = true;
    }

    return cookie;
  };

  if (cookieStrings) {
    if (Array.isArray(cookieStrings)) {
      return cookieStrings.map(cookieString => {
        return parseCookieString(cookieString);
      });
    } else {
      return [parseCookieString(cookieStrings)];
    }
  }

  return;
};

const headers = generateRequestHeaders(args['H']);
let cookies;
try {
  cookies = generateCookiesHeaders(args['b'], url.href);
} catch (err) {
  errorLogger.log(`-b --cookie is not a valid cookie string: ${err.message}`);
  process.exitCode = 1;
  return;
}

const options = {
  requestHeader: (!!args['v']),
  responseHeader: (!!args['v']),
  waitUntil: args['waituntil'],
  maxTime: maxTimeSeconds * 1000,
  userAgent: args['user-agent'],
  logger: logger,
  errorLogger: errorLogger,
  referer: referer,
  headers: headers,
  cookies: cookies,
  trace: trace,
  method: args['X'] || args['request'],
  data: args['d'] || args['data'],
  viewport: viewport,
  waitSelector: args['wait-selector'] || args['w'],
  cdpUrl: cdpUrl,
  accessibilityTree: accessibilityTree,
  markdown: markdown
};

if (!!url == false) {
  console.log('URL must be specificed');
  process.exitCode = 1;
  return;
}

domcurl(url, options)
    .then(() => {
      process.exit(0);
    })
    .catch(() => {
      process.exit(1);
    });
