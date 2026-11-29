const {URL} = require('url');
const {Logger, ErrorLogger} = require('./output.js');
const puppeteer = require('puppeteer');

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

  const logger = options.logger || new Logger();
  const errorLogger = options.errorLogger || new ErrorLogger();
  let browser;

  try {
    const launchOptions = {
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    };
    if (options.headless !== undefined) {
      launchOptions.headless = options.headless;
    }
    if (options.executablePath) {
      launchOptions.executablePath = options.executablePath;
    }

    browser = await puppeteer.launch(launchOptions);
    const page = await browser.newPage();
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

    const html = await page.content();
    if (options.logger) {
      logger.log(html);
    }

    return html;
  } catch (err) {
    if (options.errorLogger) {
      errorLogger.log(err);
    }
    throw err;
  } finally {
    if (browser) {
      await browser.close();
    }
  }
};

module.exports = domcurl;
module.exports.domcurl = domcurl;
