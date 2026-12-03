# Third-party notices

## hermes-agent

This plugin's behavior — the `skill_manage` action set, the creation-nudge
review, and the curator lifecycle — is adapted from **hermes-agent** by Nous
Research. Parts of the design and prompt wording follow that project. This is
an independent implementation for DeepSeek Harness, not a fork, and it is not
affiliated with or endorsed by Nous Research.

Source: https://github.com/NousResearch/hermes-agent

```
MIT License

Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## DeepSeek Harness

The plugin runs against DeepSeek Harness (`@deepseek-ai/*`). DSH is a separate
project with its own license; this repository does not redistribute it. The
`@deepseek-ai/schemastery` peer dependency is installed by npm/pnpm from the
public registry.
