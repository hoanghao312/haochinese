const DROP_WITH_CHILDREN = new Set([
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'textarea',
  'select',
  'button',
  'svg',
  'math',
  'noscript',
  'template',
  'base',
  'link',
  'meta',
  'title',
  'head'
]);

const ALLOWED_TAGS = new Set([
  'p', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'mark', 'small', 'sub', 'sup',
  'span', 'div', 'blockquote', 'pre', 'code', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'a', 'img', 'ruby', 'rt', 'rp', 'details', 'summary'
]);

const GLOBAL_ALLOWED_ATTRS = new Set([
  'className',
  'class',
  'title',
  'dir',
  'lang',
  'colSpan',
  'colspan',
  'rowSpan',
  'rowspan',
  'align',
  'start'
]);

function isSafeUrl(rawUrl: unknown, allowedProtocols: string[]): string | null {
  if (typeof rawUrl !== 'string') return null;
  // Strip control characters and leading/trailing whitespace before parsing
  const cleaned = rawUrl.replace(/[\u0000-\u001F\u007F]+/g, '').trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('#')) return cleaned;

  // Reject protocol-relative // urls? Allow only explicit http/https/mailto or relative paths if safe
  const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned);
  if (!hasExplicitScheme && !cleaned.startsWith('//')) {
    return cleaned;
  }

  try {
    const parsed = new URL(cleaned);
    if (allowedProtocols.includes(parsed.protocol)) {
      return cleaned;
    }
  } catch {
    return null;
  }
  return null;
}

function sanitizeProperties(tagName: string, rawProps: Record<string, any> | undefined): Record<string, any> {
  if (!rawProps) return {};
  const nextProps: Record<string, any> = {};

  for (const [key, value] of Object.entries(rawProps)) {
    const lower = key.toLowerCase();
    // Never allow inline event handlers or raw CSS
    if (lower.startsWith('on') || lower === 'style' || lower === 'srcdoc' || lower === 'formaction') {
      continue;
    }

    if (tagName === 'a') {
      if (lower === 'href') {
        const safeHref = isSafeUrl(value, ['http:', 'https:', 'mailto:']);
        if (safeHref) nextProps.href = safeHref;
        continue;
      }
      if (lower === 'target' && (value === '_blank' || value === '_self')) {
        nextProps.target = value;
        continue;
      }
      if (lower === 'rel') {
        nextProps.rel = typeof value === 'string' ? value : Array.isArray(value) ? value.join(' ') : undefined;
        continue;
      }
    }

    if (tagName === 'img') {
      if (lower === 'src') {
        const safeSrc = isSafeUrl(value, ['http:', 'https:']);
        if (safeSrc) nextProps.src = safeSrc;
        continue;
      }
      if (lower === 'alt' && typeof value === 'string') {
        nextProps.alt = value;
        continue;
      }
      if ((lower === 'width' || lower === 'height') && (typeof value === 'number' || typeof value === 'string')) {
        nextProps[lower] = value;
        continue;
      }
    }

    if (tagName === 'input' && lower === 'type' && value === 'checkbox') {
      // Ignored because input is dropped above
      continue;
    }

    if (GLOBAL_ALLOWED_ATTRS.has(key) || GLOBAL_ALLOWED_ATTRS.has(lower)) {
      nextProps[key] = value;
    }
  }

  if (tagName === 'a' && nextProps.href) {
    if (nextProps.target === '_blank') {
      nextProps.rel = 'noopener noreferrer';
    }
  }

  return nextProps;
}

function sanitizeNodes(nodes: any[]): any[] {
  const result: any[] = [];
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'text') {
      result.push(node);
      continue;
    }
    if (node.type !== 'element') {
      // Drop comments, raw HTML fragments, doctypes, etc.
      continue;
    }

    const tagName = String(node.tagName || '').toLowerCase();
    if (!tagName || DROP_WITH_CHILDREN.has(tagName)) {
      continue;
    }

    const sanitizedChildren = Array.isArray(node.children) ? sanitizeNodes(node.children) : [];

    if (!ALLOWED_TAGS.has(tagName)) {
      // Preserve readable inner content while stripping disallowed wrapper tag
      result.push(...sanitizedChildren);
      continue;
    }

    // Drop images whose src was rejected
    const properties = sanitizeProperties(tagName, node.properties);
    if (tagName === 'img' && !properties.src) {
      continue;
    }

    result.push({
      ...node,
      tagName,
      properties,
      children: sanitizedChildren
    });
  }
  return result;
}

/**
 * Rehype plugin that strips unsafe tags, event-handler properties, styles,
 * and dangerous URL protocols after `rehype-raw`.
 */
export function rehypeSafeSanitize() {
  return (tree: any) => {
    if (tree && Array.isArray(tree.children)) {
      tree.children = sanitizeNodes(tree.children);
    }
  };
}
