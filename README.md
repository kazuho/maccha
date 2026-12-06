Maccha (抹茶)
===

ChatGPT is a powerful tool but since it is a Web-based tool, it lacks the capability to access local files or run commands.

Maccha is an HTTP proxy intended to be run on macOS locally, providing:

* read access to all local files
* write access to files under `~/maccha`
* any execution of local commands, with the above access privileges

Internally, maccha uses sandbox-exec (1) for sandboxes.

The web interface is a dead copy of llama.cpp and its license is subject to that of llama.cpp.

See screenshot: [screenshot](https://raw.githubusercontent.com/kazuho/maccha/230463d97947fa8b051bd02f7ad2bbded1aa8ff4/doc/assets/screenshot.png).



Setup
---

1. Git clone this repository, e.g., to `~/projects`.
2. To create the working directory for maccha, run `mkdir ~/maccha`.
3. Run maccha.js. For OpenAI, set `OPENAI_API_KEY` (e.g., `OPENAI_API_KEY=... node ~/projects/maccha/maccha.js`).
4. Open [http://127.0.0.1:11434](http://127.0.0.1:11434).
5. Try asking things like "What time is it in Tokyo?", "take a screenshot of the active window!"

Useful Commands
---

To faccilitate AI assistance over the local environment, following commands are provided. They can be either called via chat or directly in the console:

* `maccha-activate-app`: activates a macOS application and optionally simulates a keystroke
* `maccha-filter`: an AI agent that processes data and returns the result (can be used to filter data)
* `maccha-ocr`: an OCR program that converts images to text
* `maccha-windowcapture`: captures the active window and saves it as an image

The chat agent understands that these commands are available.

Switching between the Models
---

By default, maccha connects to OpenAI API, specifying `gpt-4.1-mini` as the model to be used.

Set `MACCHA_DEFAULT_MODEL` when starting Maccha to change the default. For example, run `MACCHA_DEFAULT_MODEL=127.0.0.1:8080 node maccha.js` to use a local server.

Adding `/model:<model-name>` to the end of a chat message overrides the default.
If the model name starts with `gpt`, then OpenAI is used as the backend, with the model name specifying the actual model.
Otherwise, model name is interpreted as `host:port` specifying where a local LLM server is being run.

Offline Wikipedia
---

Set `MACCHA_WIKIPEDIA_ZIM` at startup to enable offline Wikipedia search and article fetching.

```sh
MACCHA_WIKIPEDIA_ZIM=r7:tmp/wikipedia_ja_all_nopic_2026-06.zim node maccha.js
```

With `host:path`, Maccha runs `kiwix-search` and `zimdump` over SSH using noninteractive authentication. With a path such as `/path/to/wikipedia.zim`, Maccha runs both programs locally. Install the programs on the machine that holds the archive.

`wikipedia_search` returns article titles and Wikipedia URLs. `fetchURL` opens article URLs for the archive's Wikipedia edition from the ZIM and resolves relative article links to Wikipedia URLs. It returns Markdown by default and provides a local file path for articles that exceed the 4 KiB preview.

Maccha infers the edition from a filename such as `wikipedia_ja_all_nopic_2026-06.zim`. For a renamed archive, the default edition is `ja`. Set `MACCHA_WIKIPEDIA_LANG` to override the edition.
