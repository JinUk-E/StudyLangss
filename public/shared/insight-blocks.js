// Browser side of the insight renderer: the HTML string comes from the shared insight-html.js (the server uses the same file); the browser only parses it into nodes.
import { blocksHtml, sourcesHtml } from '/shared/insight-html.js';
const fragment = html => { const template = document.createElement('template'); template.innerHTML = html; return template.content; };
export const renderBlocks = blocks => fragment(blocksHtml(blocks));
export const renderSources = sources => fragment(sourcesHtml(sources));
