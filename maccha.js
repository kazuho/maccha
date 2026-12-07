// proxy.js
// Express server wrapping llama.cpp server with OpenAI function-calling semantics
// Logs client requests/responses and model requests/responses to console

const axios = require('axios');
const bodyParser = require('body-parser');
const express = require('express');
const forge = require('node-forge');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const tls = require('tls');
const TurndownService = require('turndown');
const { promisify } = require('util');
const { v4: uuidv4 } = require('uuid');

const HOME_DIRECTORY = os.homedir();
const KEY_FILE = path.join(HOME_DIRECTORY, '.maccha.privatekey.pem');
const CERTIFICATE_FILE = path.join(HOME_DIRECTORY, '.maccha.certificate.pem');
const PORT = 11434;
const MACCHA_ROOT = __dirname;
const wikipediaArchive = parseWikipediaArchive(process.env.MACCHA_WIKIPEDIA_ZIM);

// add maccha/bin to PATH (if it is not already in PATH)
const path_env = process.env.PATH.split(':');
if (!path_env.includes(path.join(MACCHA_ROOT, 'bin'))) {
  process.env.PATH = `${path.join(MACCHA_ROOT, 'bin')}:${process.env.PATH}`;
}

// switch to the sandbox directory or ask the user to create it
try {
  process.chdir(path.join(HOME_DIRECTORY, 'maccha'));
} catch (err) {
  console.log('The maccha sandbox directory does not exist. Please create it by running `mkdir ~/maccha`');
  process.exit(1);
}

// create sandbox file as ~/.maccha.sandbox.pf, overwriting if it exists
fs.writeFileSync(path.join(HOME_DIRECTORY, '.maccha.sandbox.pf'), `(version 1)
(deny default)
(allow sysctl-read)
(allow process-fork)
(allow process-exec)
(allow network* (remote ip "localhost:${PORT}"))
(allow file-read*)
(allow file-read-metadata)
(allow file-write* (subpath "${HOME_DIRECTORY}/maccha"))
(deny file-write*)
`);

// create private key and CA certificate for the proxy
if (!fs.existsSync(KEY_FILE) || !fs.existsSync(CERTIFICATE_FILE)) {
  /* generate private key */
  const key = forge.pki.rsa.generateKeyPair(2048);
  fs.writeFileSync(KEY_FILE, forge.pki.privateKeyToPem(key.privateKey));
  /* generate a self-signed (i.e., root) certificate */
  const cert = forge.pki.createCertificate();
  cert.publicKey = key.publicKey;
  cert.serialNumber = Date.now().toString();
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  cert.setSubject([{ name: 'commonName', value: 'localhost' }]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([
    {name: 'basicConstraints', cA: true, critical: true},
    {name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true, critical: true},
    {name: 'subjectKeyIdentifier'},
  ]);
  cert.sign(key.privateKey, forge.md.sha256.create());
  fs.writeFileSync(CERTIFICATE_FILE, forge.pki.certificateToPem(cert));
}

// In-memory map to track original messages by id
const messageStore = new Map();

// Function definitions
async function runCommand(input, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const proc = spawn('sandbox-exec',
      [
        '-f',
        `${HOME_DIRECTORY}/.maccha.sandbox.pf`,
        'env',
        `MACCHA_HOSTPORT=127.0.0.1:${PORT}`,
        `http_proxy=127.0.0.1:${PORT}`,
        `https_proxy=127.0.0.1:${PORT}`,
        `SSL_CERT_FILE=${CERTIFICATE_FILE}`,
        `REQUESTS_CA_BUNDLE=${CERTIFICATE_FILE}`,
        `CURL_CA_BUNDLE=${CERTIFICATE_FILE}`,
        'bash',
        '-c',
        input.cmd,
      ], {detached: Boolean(signal)});
    const abort = () => {
      if (!proc.pid) return;
      try {
        process.kill(-proc.pid, 'SIGTERM');
      } catch (error) {
        if (error.code !== 'ESRCH') console.error('Error stopping command:', error);
      }
    };
    signal?.addEventListener('abort', abort, {once: true});
    let output = '';
    proc.stdout.on('data', (chunk) => {
      output += chunk.toString();
    });
    proc.stderr.on('data', (chunk) => {
      output += chunk.toString();
    });
    proc.on('error', (err) => {
      reject(err);
    });
    proc.stdin.on('error', (err) => {
      if (err.code !== 'EPIPE') reject(err);
    });
    proc.on('close', () => {
      signal?.removeEventListener('abort', abort);
      resolve(output);
    });
    if (input.stdin != null)
      proc.stdin.write(input.stdin);
    proc.stdin.end();
  });
}
runCommand.llm = {
  description: `Provices access to bash shell on macOS that the user is using.

You can:
* Run arbitrary commands (e.g., ls, cat, curl); outputs to stdout and stderr are returned.
* Use redirects and pipes.
* Write to the current directory (i.e, ${path.join(HOME_DIRECTORY, 'maccha')}); other directories are read-only.

Also, special commands are available:
* \`maccha-activate-app\`: activates a macOS application and optionally simulates a keystroke
* \`maccha-filter\`: an AI agent that processes data and returns the result (can be used to filter data)
* \`maccha-ocr\`: an OCR program that converts images to text
* \`maccha-windowcapture\`: captures the window and saves it as an image

For details, consult \`--help\` of each command.
`,
  parameters: {
    type: 'object',
    properties: {
      cmd: { type: "string", description: "command line"},
      stdin: { type: "string", description: "data to be fed into stdin"},
    },
    required: ["cmd"],
  },
};

async function runBc(input) {
  return runCommand({ cmd: "bc -l", formula: input.stdin });
}
runBc.llm = {
  description: 'calculates formulas and returns the result, by calling the bc command',
  parameters: {
    type: 'object',
    properties: {
      formula: { type: "string", description: "the formula to calculate"},
    },
    required: ["formula"]
  }
};

async function runPython3(input, signal) {
  return runCommand({cmd: 'python3 /dev/stdin', stdin: input.script}, signal);
}
runPython3.llm = {
  description: 'Runs given python3 script. Outputs to stdout and stderr are returned. This function is a wrapper of `runCommand`, and therefore shares the same access privileges.',
  parameters: {
    type: 'object',
    properties: {
      script: { type: "string", description: "python3 script"},
    },
    required: ["script"]
  }
};

const webSearchRoutes = [
  [/^(?:www\.)?google\.(?:com|[a-z]{2}|(?:co|com)\.[a-z]{2})$/, /^\/(?:search|webhp)?$/, 'q'],
  [/^(?:www\.|cn\.)?bing\.com$/, /^\/(?:images\/|news\/|videos\/)?search$/, 'q'],
  [/^(?:(?:www|html|lite)\.)?duckduckgo\.com$/, /^\/(?:html|lite)?$/, 'q'],
  [/^search\.brave\.com$/, /^\/search$/, 'q'],
  [/^(?:[a-z]{2}\.)?search\.yahoo\.(?:com|co\.jp)$/, /^\/search$/, 'p'],
];

function isWebSearchURL(url) {
  const host = url.hostname.replace(/\.$/, '');
  const route = url.pathname.replace(/\/$/, '') || '/';
  return webSearchRoutes.some(([hostname, pathname, query]) =>
    hostname.test(host) && pathname.test(route) && url.searchParams.has(query));
}

async function fetchURL(input, signal) {
  try {
    let url = new URL(input.url);
    let resp;
    for (let redirects = 0; ; redirects++) {
      if (isWebSearchURL(url)) {
        return {error: wikipediaArchive
          ? 'Web search engine results are blocked. Use wikipedia_search to find relevant articles, then use fetchURL to open their URLs and follow relevant links.'
          : 'Web search engine results are blocked. Search Wikipedia for relevant articles, then use fetchURL to read those articles and follow relevant links.'};
      }

      if (wikipediaArchive && !url.port && url.pathname.startsWith('/wiki/') &&
          (url.protocol === 'https:' || url.protocol === 'http:') &&
          url.hostname.replace(/\.m\.wikipedia\.org$/, '.wikipedia.org') === wikipediaArchive.hostname) {
        return await readWikipediaArticle(url, input.asMarkdown ?? true, signal);
      }

      resp = await fetch(url, {method: 'GET', redirect: 'manual', signal});
      const location = resp.headers.get('location');
      if (![301, 302, 303, 307, 308].includes(resp.status) || location === null) break;

      await resp.body?.cancel();
      if (redirects === 20) throw new Error('fetchURL exceeded the redirect limit');
      url = new URL(location, url);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('fetchURL redirects must use HTTP or HTTPS');
      }
    }

    const contentType = resp.headers.get("content-type");
    const isPDF = /^application\/pdf(?:;|$)/i.test(contentType) ||
      (/\.pdf$/i.test(url.pathname) && (!contentType || /^application\/octet-stream(?:;|$)/i.test(contentType)));
    if (input.asMarkdown && isPDF) {
      const pdf = Buffer.from(await resp.arrayBuffer());
      const body = await pdfToMarkdown(pdf, signal);
      return await previewBody({status: resp.status, 'content-type': 'text/markdown', body});
    }

    const isHTML = /^text\/html(?:;|$)/i.test(contentType);
    const bytes = Buffer.from(await resp.arrayBuffer());
    let body = decodeResponseText(bytes, contentType, isHTML);

    if (input.asMarkdown && isHTML) {
      body = htmlToMarkdown(body);
    }

    const result = {status: resp.status, "content-type": contentType, body};
    return input.asMarkdown ? await previewBody(result) : result;
  } catch (error) {
    return {error: error.cause?.message ?? error.message, code: error.cause?.code ?? error.code};
  }
}

function charsetParameter(value) {
  const match = value?.match(/(?:^|;)\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/i);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function decoderForCharset(charset) {
  if (!charset) return undefined;
  try {
    return new TextDecoder(charset);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return undefined;
  }
}

function decodeResponseText(bytes, contentType, isHTML) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder().decode(bytes);

  const headerDecoder = decoderForCharset(charsetParameter(contentType));
  if (headerDecoder) return headerDecoder.decode(bytes);

  if (isHTML) {
    // Read the ASCII-compatible meta declarations before decoding the document.
    const prefix = bytes.subarray(0, 1024).toString('latin1').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
    for (const [tag] of prefix.matchAll(/<meta\s+(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi)) {
      const attrs = new Map();
      for (const [, name, doubleQuoted, singleQuoted, unquoted] of tag.slice(5, -1)
        .matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
        attrs.set(name.toLowerCase(), doubleQuoted ?? singleQuoted ?? unquoted);
      }
      const charset = attrs.get('charset') || (attrs.get('http-equiv')?.toLowerCase() === 'content-type'
        ? charsetParameter(attrs.get('content')) : undefined);
      const decoder = decoderForCharset(charset);
      if (decoder) return decoder.decode(bytes);
    }
  }
  return new TextDecoder().decode(bytes);
}

async function pdfToMarkdown(pdf, signal) {
  const script = String.raw`
    ObjC.import('PDFKit');
    const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
    const document = $.PDFDocument.alloc.initWithData(data);
    if (document.isNil()) throw new Error('Invalid PDF');
    if (document.isLocked) throw new Error('PDF is password protected');

    const sections = [];
    for (let index = 0; index < document.pageCount; index++) {
      const text = (ObjC.unwrap(document.pageAtIndex(index).string) || '').trim();
      if (text) sections.push('## Page ' + (index + 1) + '\n\n' + text);
    }
    sections.join('\n\n');
  `;
  const markdown = await new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script],
      {signal, timeout: 30000, maxBuffer: 8 * 1024 * 1024}, (error, stdout, stderr) => {
        if (error) reject(new Error(stderr.trim() || 'Could not extract PDF text'));
        else resolve(stdout.trim());
      });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') reject(error);
    });
    child.stdin.end(pdf);
  });
  if (!markdown) throw new Error('PDF has no extractable text');
  return markdown;
}

function htmlToMarkdown(html, articleURL) {
  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    emDelimiter: "*",
  });
  turndown.remove(['script', 'style', 'nav', '.ad-banner']);
  if (articleURL) {
    // Archived relative links use ZIM entry paths, with no /wiki prefix.
    const archiveURL = new URL(articleURL);
    archiveURL.pathname = articleURL.pathname.slice('/wiki'.length);
    turndown.addRule('wikipediaLinks', {
      filter(node) {
        const href = node.nodeName === 'A' && node.getAttribute('href')?.trim();
        return Boolean(href && !/^(?:#|[a-z][a-z0-9+.-]*:)/i.test(href));
      },
      replacement(content, node) {
        const href = node.getAttribute('href').trim();
        let link;
        try {
          link = new URL(href, archiveURL);
        } catch {
          return content;
        }
        if (!href.startsWith('//') && !/^\/(?:wiki|w)\//.test(href)) {
          link.pathname = `/wiki${link.pathname}`;
        }
        return `[${content}](<${link.href}>)`;
      },
    });
  }
  return turndown.turndown(html);
}

function shellQuote(arg) {
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

async function previewBody(result) {
  const {body} = result;
  const previewLimit = 4096;
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  if (bodyBytes <= previewLimit) return result;

  const fullBodyPath = path.join(os.tmpdir(), `maccha-fetch-${uuidv4()}.txt`);
  await fs.promises.writeFile(fullBodyPath, body, {encoding: 'utf8', flag: 'wx', mode: 0o600});

  // Buffer.write stops before a character that would cross the byte limit.
  const preview = Buffer.alloc(previewLimit);
  const previewBytes = preview.write(body, 'utf8');
  const quotedPath = shellQuote(fullBodyPath);
  return {
    ...result,
    body: preview.toString('utf8', 0, previewBytes),
    full_body_path: fullBodyPath,
    note: [
      `Showing the first ${previewBytes} of ${bodyBytes} UTF-8 bytes. See full_body_path for the complete output.`,
      `Use runCommand with tail -c +${previewBytes + 1} ${quotedPath} | head -c ${previewLimit} to read the next portion,`,
      `or grep -n -m 20 -F -- 'search term' ${quotedPath} | head -c ${previewLimit} to find relevant lines.`,
    ].join(' '),
  };
}

fetchURL.llm = {
  description: 'Fetches a specific page. ' + (wikipediaArchive
    ? 'Use this tool to open URLs returned by wikipedia_search and follow relevant links. '
    : 'Use Wikipedia to find relevant articles and follow links from them. ') +
    'Web search engine results are blocked. Markdown mode converts HTML and extracts text from PDFs. Large responses include a preview and a local file with the full output.',
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "URL to fetch" },
      asMarkdown: { type: "string", description: "Converts HTML or PDF text to Markdown. Set to true unless the original content is needed."},
    },
    required: ["url"]
  }
};

function parseWikipediaArchive(value) {
  if (!value) return null;
  const separator = value.indexOf(':');
  const host = separator === -1 ? undefined : value.slice(0, separator);
  const filename = separator === -1 ? value : value.slice(separator + 1);
  if (separator !== -1 && (!host || !filename)) {
    throw new Error('MACCHA_WIKIPEDIA_ZIM requires both a host and an archive path in SSH mode');
  }
  const edition = (process.env.MACCHA_WIKIPEDIA_LANG ||
    path.basename(filename).match(/^wikipedia_([a-z0-9-]+)(?:_|\.zim$)/i)?.[1] || 'ja').toLowerCase();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(edition)) {
    throw new Error('MACCHA_WIKIPEDIA_LANG must be a Wikipedia language code');
  }
  return {host, filename, hostname: `${edition}.wikipedia.org`};
}

function wikipediaArticleURL(title) {
  const articlePath = title.replaceAll(' ', '_').split('/').map(encodeURIComponent).join('/');
  return `https://${wikipediaArchive.hostname}/wiki/${articlePath}`;
}

const execFileAsync = promisify(execFile);

async function runWikipediaCommand(command, args, signal) {
  const {host} = wikipediaArchive;
  const options = {timeout: 15000, maxBuffer: 8 * 1024 * 1024, signal};
  const {stdout} = host
    ? await execFileAsync('ssh', ['-n', '-o', 'BatchMode=yes', '--', host, [command, ...args].map(shellQuote).join(' ')], options)
    : await execFileAsync(command, args, options);
  return stdout;
}

function wikipediaCommandError(error) {
  return {error: (error.stderr?.trim() || error.message).slice(0, 512)};
}

async function wikipedia_search(input, signal) {
  if (typeof input?.query !== 'string' || !input.query.trim() || input.query.includes('\0')) {
    return {error: 'Provide a nonempty Wikipedia title query'};
  }
  try {
    const output = await runWikipediaCommand('kiwix-search', ['-s', '--', wikipediaArchive.filename, input.query.trim()], signal);
    // libzim can print its stemming diagnostic to stdout alongside titles.
    const titles = output.split('\n').map(line => line.trim())
      .filter(line => line && !/^No stemming for language '[^']+'$/.test(line));
    return {
      results: titles.slice(0, 10).map(title => ({title, url: wikipediaArticleURL(title)})),
    };
  } catch (error) {
    return wikipediaCommandError(error);
  }
}

wikipedia_search.llm = {
  description: 'Search Wikipedia article titles and return matching titles and URLs.',
  parameters: {
    type: 'object',
    properties: {query: {type: 'string', description: 'Article title or part of a title, in the language of the archive'}},
    required: ['query'],
  },
};

async function readWikipediaArticle(url, asMarkdown, signal) {
  const articlePath = decodeURIComponent(url.pathname.slice('/wiki/'.length)).replaceAll(' ', '_');
  if (!articlePath || articlePath.includes('\0')) {
    return {error: 'Provide a URL for a Wikipedia article'};
  }
  const archiveArgs = ['--', wikipediaArchive.filename];
  let selector = `--url=${articlePath}`;
  try {
    for (let depth = 0; depth < 10; depth++) {
      const entry = await runWikipediaCommand('zimdump', ['list', '--details', selector, ...archiveArgs], signal);
      const redirect = entry.match(/^\* redirect index:\s*(\d+)$/m);
      if (redirect) {
        selector = `--idx=${redirect[1]}`;
        continue;
      }
      const contentType = entry.match(/^\* mime-type:[ \t]*(text\/html(?:;[^\r\n]*)?)$/mi)?.[1];
      if (!contentType) {
        return {error: 'The Wikipedia entry is not an HTML article'};
      }
      const html = await runWikipediaCommand('zimdump', ['show', selector, ...archiveArgs], signal);
      const title = entry.match(/^\* title:[ \t]*(.+)$/m)?.[1] || articlePath;
      const canonicalURL = new URL(wikipediaArticleURL(entry.match(/^path: (.+)$/m)?.[1] || articlePath));
      const result = {status: 200, title, url: canonicalURL.href, 'content-type': contentType, body: html};
      return asMarkdown
        ? await previewBody({...result, 'content-type': 'text/markdown', body: htmlToMarkdown(html, canonicalURL)})
        : result;
    }
    return {error: 'The Wikipedia article exceeded the redirect limit'};
  } catch (error) {
    return wikipediaCommandError(error);
  }
}

function save_file(input, signal) {
  /* saves input.content to input.path */
  return runCommand({cmd: `cat > ${input.path}`, stdin: input.content}, signal);
}

save_file.llm = {
  description: "Saves input.content to input.path",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "path to save the file"},
      content: { type: "string", description: "content to be saved"},
    },
    required: ["path", "content"]
  }
};

const functions = Object.fromEntries(
  [
    ...(wikipediaArchive ? [wikipedia_search] : []),
    runPython3,
    fetchURL,
    runCommand,
    save_file,
  ].map(def => [def.name, def]));

const app = express();
app.use(bodyParser.json({ limit: '50mb' }));

// Expand any message IDs back to full messages
function expandClientMessages(body) {
  if (!Array.isArray(body.messages)) return;
  console.log('Received client messages:', JSON.stringify(body.messages, null, 2));
  body.messages = body.messages.flatMap(m => {
    var recovered = [];
    var match;
    while ((match = m.content.match(/^function-call:([^\n]+)(?:\n(.*)|)$/s)) != null) {
      var id = match[1];
      m.content = match[2] != null ? match[2] : "";
      if (messageStore.has(id))
        recovered.push(...messageStore.get(id));
    }
    recovered.push(m);
    return recovered;
  });
}

async function callLLMJson(body, signal, onToolProgress) {
  let messages = body.messages || [];
  const prefixes = [];
  const toolCalls = [];
  let previousFetchURL;
  let finalContent = '';
  let timings;
  const headers = {'Content-Type': 'application/json'};
  let endpoint;

  // determine the model to be used, either gpt-* (which means openai) or a custom endpoint (host:port)
  const model = messages.slice().reverse().reduce((acc, m) => {
    if (acc || m.role !== 'user') return acc;
    var match = m.content.match(/\/model:([a-z0-9-\.:]+)\s*$/);
    return match ? match[1] : null;
  }, null) || process.env.MACCHA_DEFAULT_MODEL || 'gpt-4.1-mini';
  console.log(`Model message: ${model}`);

  // remove routing insns
  messages = messages.map(m => ({ ...m, content: m.content.replace(/\s*\/(qwen|gpt)\s*$/, "") }));

  const systemInstructions = [
    `The current date and time is ${new Date().toString()}.`,
    'Cite the sources you use for factual answers, with links to those sources.',
  ];
  if (wikipediaArchive) {
    systemInstructions.push('For factual questions, use Wikipedia as your primary source. Before answering, search with wikipedia_search and open the relevant article URLs with fetchURL.');
  }
  // Keep one leading system message for backends that require a single system turn.
  let firstNonSystem = 0;
  while (messages[firstNonSystem]?.role === 'system') {
    systemInstructions.push(messages[firstNonSystem++].content);
  }
  messages = [{role: 'system', content: systemInstructions.join('\n\n')}, ...messages.slice(firstNonSystem)];

  while (true) {
    signal?.throwIfAborted();
    let upstream;
    if (model.match(/^gpt/i)) {
      if (process.env.OPENAI_API_KEY == null) {
        throw new Error("OPENAI_API_KEY is not set");
      }
      endpoint = 'https://api.openai.com/v1/chat/completions';
      headers['Authorization'] = `Bearer ${process.env.OPENAI_API_KEY}`;
      upstream = {
        model: model,
        messages,
        functions: Object.entries(functions).map(([name, fn]) => ({
          name,
          description: fn.llm.description,
          parameters: fn.llm.parameters
        })),
        function_call: 'auto',
        stream: false,
      };
    } else {
      endpoint = `http://${model}/v1/chat/completions`;
      upstream = {
        ...body,
        tools: Object.entries(functions).map(([name, fn]) => ({
          type: 'function',
          function: {
            name,
            description: fn.llm.description,
            parameters: fn.llm.parameters
          }
        })),
        stream: false,
        chat_format: 'chatml-function-calling',
        messages };
    }
    console.log(`Sending to ${endpoint}:`, JSON.stringify(upstream, null, 2));

    const r1 = await axios.post(endpoint, upstream, {headers, signal});
    console.log('Model response:', JSON.stringify(r1.data, null, 2));
    const c1 = r1.data.choices[0];

    let calls;
    if (c1.finish_reason === 'tool_calls' && c1.message.tool_calls?.length) {
      calls = c1.message.tool_calls;
    } else if (c1.finish_reason === 'function_call') {
      calls = [{ function: c1.message.function_call }];
    } else {
      finalContent = c1.message.content;
      timings = r1.data.timings;
      break;
    }

    const results = [];
    for (const call of calls) {
      signal?.throwIfAborted();
      const fn = call.function.name;
      const args = JSON.parse(call.function.arguments || '{}');

      console.log(`Calling function ${fn} with args:`, args);
      onToolProgress?.(formatToolProgress(fn, args));
      const url = fn === 'fetchURL' ? args?.url : undefined;
      const repeatedFetch = typeof url === 'string' && url === previousFetchURL;
      const resObj = repeatedFetch
        ? {status: 400, error: 'Duplicate fetch refused. The previous fetchURL call already requested this URL. Use the previous result or try a different approach.'}
        : await functions[fn](args, signal);
      if (fn === 'fetchURL') previousFetchURL = url;
      signal?.throwIfAborted();
      console.log(`Function ${fn} result:`, resObj);
      toolCalls.push({name: fn, arguments: args});

      const content = JSON.stringify(resObj);
      results.push(c1.finish_reason === 'tool_calls'
        ? { role: 'tool', tool_call_id: call.id, content }
        : { role: 'function', name: fn, content });
    }

    const randId = uuidv4();
    prefixes.push(`function-call:${randId}\n`);

    if (c1.message.content == null)
      c1.message.content = "";
    const exchange = [c1.message, ...results];
    messageStore.set(randId, exchange);
    messages = [...messages, ...exchange];
    continue;
  }

  const metadata = {
    ...(timings && {timings}),
    ...(toolCalls.length && {maccha_tool_calls: toolCalls}),
  };
  return {prefixes, finalContent, metadata};
}

function formatToolProgress(name, args) {
  const argument = {
    runCommand: 'cmd',
    runPython3: 'script',
    fetchURL: 'url',
    save_file: 'path',
    wikipedia_search: 'query',
  }[name];
  let detail = args?.[argument];
  if (name === 'fetchURL' && typeof detail === 'string') {
    try {
      detail = decodeURI(detail);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
    }
  }
  const text = typeof detail === 'string' ? `${name} ${detail}` : name;
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 500 ? `${line.slice(0, 499)}…` : line;
}

app.use((req, res, next) => {
  if (req.headers.host != null && req.headers.host.match(/^127.0.0.1(?::|$)/)) {
    next();
    return;
  }
  const url = new URL(req.url, `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`);
  console.log(`Proxy middleware request: ${req.method} ${url}`);
  if (req.method !== 'GET') {
    res.setHeader('Content-Type', 'text/plain');
    res.status(405).send('Method Not Allowed');
    return;
  }

  /* send the GET request and forward the response <--- HERE */
  fetch(url, {
    method: "GET",
    headers: req.headers,
  }).then(async (forwardResponse) => {
    for (const [name, value] of Object.entries(req.headers)) {
      res.setHeader(name, value);
    }
    res.status(forwardResponse.status);
    const body = await forwardResponse.arrayBuffer();
    res.send(Buffer.from(body));
  }).catch((err) => {
      console.error('Error forwarding request:', err);
      res.status(503).send('Internal Server Error');
    });
  });

app.post('/v1/chat/completions', async (req, res) => {
  const controller = new AbortController();
  res.once('close', () => {
    if (!res.writableEnded) controller.abort();
  });

  const emitChunk = (delta, metadata) => {
    const chunk = {choices: [{delta, index: 0, finish_reason: null}], ...metadata};
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  try {
    // Expand IDs
    expandClientMessages(req.body);

    const {maccha_tool_progress: showProgress, ...body} = req.body;
    const isStream = body.stream === true;

    if (isStream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();

      emitChunk({role: "assistant"});
    }

    const onToolProgress = isStream && showProgress === true
      ? line => emitChunk({}, {maccha_tool_progress: line})
      : undefined;
    const {prefixes, finalContent, metadata} = await callLLMJson(body, controller.signal, onToolProgress);
    controller.signal.throwIfAborted();

    console.log('Prepared history for client:', [...prefixes, finalContent]);
    if (isStream) {
      for (const msg of prefixes) {
        emitChunk({content: msg});
      }
      emitChunk({content: finalContent}, metadata);
      res.write(`data: [DONE]

`);
      console.log('Stream completed');
      res.end();
    } else {
      console.log('Sending non-stream response:', finalContent);
      res.json({ choices: [{ message: finalContent, finish_reason: 'stop' }], ...metadata });
    }
  } catch (err) {
    if (controller.signal.aborted || res.destroyed) return;
    console.error('Error in /v1/chat/completions:', err);
    if (res.headersSent) {
      res.end(`data: ${JSON.stringify({error: {message: err.toString()}})}\n\n`);
    } else {
      res.status(500).json({ error: err.toString() });
    }
  }
});

/* Some commands have to be executed out of the sandbox; they call this endpoint. */
app.post('/safe-commands', (req, res) => {
  if (process.env.MACCHA_HOSTPORT) {
    throw new Error('safe commands cannot be run when MACCHA_HOSTPORT is set');
  }
  const { exec, argv, stdin } = req.body;
  if ((exec === 'maccha-ocr' && argv.length === 1) ||
      (exec === 'maccha-windowcapture' && argv.length === 1 && argv[0] === '--base64') ||
      (exec === 'maccha-mp3' && argv.length === 1 && argv[0] === '--base64') ||
      (exec === 'maccha-activate-app')) {
    const proc = spawn(exec, argv);
    let output = '';
    proc.stdout.on('data', chunk => { output += chunk.toString(); });
    proc.stderr.on('data', chunk => { output += chunk.toString(); });
    proc.on('error', err => {
      res.status(500).send(err.message);
    });
    proc.on('close', code => {
      res.status(200).send(output);
    });
    if (stdin != null)
      proc.stdin.write(stdin);
    proc.stdin.end();
  } else {
    res.status(400).send("invalid command or arguments");
  }
});

// serve local files under htdocs
app.use(express.static(`${MACCHA_ROOT}/htdocs`));

const server = http.createServer(app);

// MITM CONNECT requests, feeding the decrypted traffic into the HTTP processing
server.on('connect', (() => {

  const keyPem = fs.readFileSync(KEY_FILE);
  const key = forge.pki.privateKeyFromPem(keyPem);
  const caCertPem = fs.readFileSync(CERTIFICATE_FILE);
  const caCert = forge.pki.certificateFromPem(caCertPem);
  const certCache = new Map();

  function getSecureContext(hostname) {
    let certPem;
    if (certCache.has(hostname)) {
      certPem = certCache.get(hostname);
    } else {
      const cert = forge.pki.createCertificate();
      cert.publicKey = caCert.publicKey;
      cert.serialNumber = Date.now().toString();
      cert.validity.notBefore = new Date();
      cert.validity.notAfter = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
      cert.setSubject([{ name: 'commonName', value: hostname }]);
      cert.setIssuer(caCert.subject.attributes);
      cert.setExtensions([
        {name: 'basicConstraints', cA: false},
        {name: 'keyUsage', digitalSignature: true, keyEncipherment: true},
        {name: 'extKeyUsage', serverAuth: true, clientAuth: true},
        {name: 'subjectAltName', altNames: [{ type: 2, value: hostname }]},
        {name: 'authorityKeyIdentifier', keyIdentifier: true},
      ]);
      cert.sign(key, forge.md.sha256.create());
      certPem = forge.pki.certificateToPem(cert);
      certCache.set(hostname, certPem);
    }
    // include CA certificate in the chain so clients see both leaf and root
    return tls.createSecureContext({ key: keyPem, cert: certPem + caCertPem });
  };

  return (req, socket, head) => {
    console.log(`CONNECT ${req.url}`);
    /* process the request / response headers */
    const [host, ] = req.url.split(':');
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.unshift(head);

    /* accept TLS and forward the decrypted traffic to the http context */
    const tlsConn = new tls.TLSSocket(socket, {
      isServer: true,
      secureContext: getSecureContext(host),
      SNICallback: (name, cb) => cb(null, getSecureContext(name)),
    });
    tlsConn.once('secure', () => {
      tlsConn.pause();
      server.emit('connection', tlsConn);
      tlsConn.resume();
    });
  };
})());

// listen
server.listen(PORT, '127.0.0.1', () => console.log(`Proxy listening on ${PORT}`));
