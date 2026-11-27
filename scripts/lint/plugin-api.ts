import type { RuleTester } from 'oxlint/plugins-dev';

export type Rule = Parameters<RuleTester['run']>[1];
type CreateRule = Exclude<Rule, { createOnce: unknown }>;
export type Context = Parameters<CreateRule['create']>[0];
export type Visitor = ReturnType<CreateRule['create']>;
export type SourceCode = Context['sourceCode'];
export type Node = Parameters<SourceCode['getScope']>[0];
export type Scope = ReturnType<SourceCode['getScope']>;
export type Variable = Scope['variables'][number];
export type Definition = Variable['defs'][number];
export type NodeOf<T extends Node['type']> = Extract<Node, { type: T }>;

export interface Plugin {
  readonly meta: { readonly name: string };
  readonly rules: Readonly<Record<string, Rule>>;
}

export type JsonValue = Context['options'][number];
export type JsonObject = Extract<JsonValue, Readonly<Record<string, unknown>>>;

export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function firstOption(context: Context): JsonObject | undefined {
  const option = context.options[0];
  return isJsonObject(option) ? option : undefined;
}

export function stringArray(value: JsonValue | undefined): readonly string[] | undefined {
  return Array.isArray(value) && value.every((item): item is string => typeof item === 'string')
    ? value
    : undefined;
}
