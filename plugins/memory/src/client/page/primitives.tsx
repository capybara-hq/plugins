import { Icon, Text } from "@capybara-hq/plugin-client";
import type { ReactNode } from "react";
import type { GraphNode } from "../../page.js";

export function State(props: { icon: string; title: string; body?: string; children?: ReactNode }) {
  return (
    <div className="cx-memory-state">
      <span className="cx-memory-state-icon" aria-hidden="true">
        <Icon name={props.icon} size={16} />
      </span>
      <Text variant="h3">{props.title}</Text>
      {props.body !== undefined ? <Text tone="muted">{props.body}</Text> : null}
      {props.children}
    </div>
  );
}

export function TypeDot({ type }: { type: GraphNode["type"] }) {
  return <span className="cx-memory-dot" data-type={type} aria-hidden="true" />;
}
