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

class Logger {
  constructor(stream) {
    this._stream = stream || process.stdout;
  }

  log(...messages) {
    messages.forEach(message => {
      const chunk = (typeof message === 'string' ||
        Buffer.isBuffer(message) ||
        ArrayBuffer.isView(message)) ?
        message :
        (message instanceof Error ?
          (message.stack || message.message) :
          String(message));
      this._stream.write(chunk);
    });
  }

  get stream() {
    return this._stream;
  }

  set stream(stream) {
    this._stream = stream;
  }
}

class ErrorLogger extends Logger {
  constructor(stream) {
    super(stream || process.stderr);
  }
}

module.exports = {
  Logger: Logger,
  ErrorLogger: ErrorLogger
};
