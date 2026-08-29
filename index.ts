import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import webSearch from "./web_search";
import webFetch from "./web_fetch";

export default function (pi: ExtensionAPI) {
  webSearch(pi);
  webFetch(pi);
}
