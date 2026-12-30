import tailwind from "@tailwindcss/postcss";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import postcss from "postcss";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown } from "streamdown";
import { expect, it } from "vitest";

it("compiles the marker utilities used by Streamdown chat lists from the web stylesheet", async () => {
  const from = resolve("apps/web/app/globals.css");
  // Only @source should contribute classes. Neither our test nor an unrelated
  // component containing the same class should mask a broken monorepo path.
  const input = (await readFile(from, "utf8")).replace('@import "tailwindcss";', '@import "tailwindcss" source(none);');
  const { css } = await postcss([tailwind({ optimize: false })]).process(input, { from });
  const html = renderToStaticMarkup(createElement(Streamdown, { children: "- One\n- Two\n\n1. First\n2. Second" }));
  expect(html).toMatch(/<ul class="[^"]*list-disc/);
  expect(html).toMatch(/<ol class="[^"]*list-decimal/);
  expect(css).toMatch(/\.list-disc\s*\{\s*list-style-type:\s*disc/);
  expect(css).toMatch(/\.list-decimal\s*\{\s*list-style-type:\s*decimal/);
});
