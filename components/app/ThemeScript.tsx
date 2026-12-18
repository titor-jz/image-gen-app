"use client";

import type { ReactElement } from "react";
import { themeInitScript } from "@/lib/client/theme";

/** Inline, blocking <head> script: restores the saved theme before first paint. */
export function ThemeScript(): ReactElement {
  return <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />;
}
