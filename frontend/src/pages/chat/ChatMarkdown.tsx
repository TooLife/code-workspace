import { Check, Copy, ExternalLink } from "lucide-react";
import { isValidElement, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import { Link } from "react-router-dom";
import remarkGfm from "remark-gfm";

function extractCodeBlock(children: ReactNode): { language: string; code: string } | null {
  const child = Array.isArray(children) ? children[0] : children;
  if (!isValidElement<{ className?: string; children?: ReactNode }>(child)) return null;
  const className = typeof child.props?.className === "string" ? child.props.className : "";
  const match = className.match(/language-([A-Za-z0-9_+-]+)/);
  const raw = child.props?.children;
  const text = Array.isArray(raw) ? raw.join("") : typeof raw === "string" ? raw : "";
  return {
    language: match?.[1] || "",
    code: text.replace(/\n$/, ""),
  };
}

function MarkdownCodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const lines = code.split("\n");
  const showLineNumbers = lines.length >= 2;

  return (
    <div className="chat-md-codeblock">
      <div className="chat-md-codeblock-head">
        <span className="chat-md-codeblock-lang">{language || "text"}</span>
        <button
          type="button"
          className="chat-md-copy-btn"
          aria-label="复制代码"
          onClick={() => {
            if (navigator.clipboard?.writeText) {
              void navigator.clipboard.writeText(code).then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1800);
              });
            }
          }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <div className="chat-md-codeblock-body">
        {showLineNumbers ? (
          <div className="chat-md-code-lines" aria-hidden="true">
            {lines.map((_, idx) => (
              <span key={idx}>{idx + 1}</span>
            ))}
          </div>
        ) : null}
        <pre>
          <code>{code}</code>
        </pre>
      </div>
    </div>
  );
}

const INTERNAL_PREFIXES = [
  "/chat",
  "/workspaces",
  "/requirements",
  "/versions",
  "/repositories",
  "/settings",
];

function isInternalRoute(href?: string): href is string {
  if (!href || !href.startsWith("/")) return false;
  return INTERNAL_PREFIXES.some((prefix) => href === prefix || href.startsWith(prefix + "/"));
}

export function ChatMarkdown({ content }: { content: string }) {
  return (
    <div className="chat-markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre({ children }) {
            const block = extractCodeBlock(children);
            if (!block) return <pre>{children}</pre>;
            return <MarkdownCodeBlock language={block.language} code={block.code} />;
          },
          code({ children, className, ...props }) {
            if (className?.includes("language-")) {
              return (
                <code className={className} {...props}>
                  {children}
                </code>
              );
            }
            return (
              <code className="chat-md-inline-code" {...props}>
                {children}
              </code>
            );
          },
          table({ children }) {
            return (
              <div className="chat-md-table-wrap">
                <table>{children}</table>
              </div>
            );
          },
          a({ href, children }) {
            if (isInternalRoute(href)) {
              return (
                <Link className="chat-md-link" to={href}>
                  {children}
                </Link>
              );
            }
            return (
              <a
                className="chat-md-link is-external"
                href={href}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span>{children}</span>
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

export function CopyMessageButton({ content }: { content: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="chat-msg-action-btn"
      aria-label="复制回复内容"
      title="复制 Markdown 回复"
      onClick={() => {
        if (navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(content).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1800);
          });
        }
      }}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
      <span>{copied ? "已复制" : "复制"}</span>
    </button>
  );
}
