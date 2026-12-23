---
name: javals-mcp
description: Queries Java symbols through JavaLS MCP tools instead of grepping or reading whole files. Use when working in a Java workspace with JavaLS running and MCP enabled, or when looking up Java types, members, references, or hierarchies.
---

# JavaLS MCP queries

When JavaLS MCP tools are available, use them for Java symbol questions. Read a file only after a tool returns a location you still need to inspect.

## Tools

- `java_status`: check whether the index is ready before trusting empty results.
- `java_search`: find types and members by name, or list a package such as `com.example`.
- `java_type`: get a compact declaration outline instead of reading the class file.
- `java_resolve`: get the declaration, signature, and javadoc for a named symbol.
- `java_references`: get precise references as `path:line: source`.
- `java_hierarchy`: `supertypes`, `subtypes`, `callers`, or `callees`.

## Usage

- Prefer these tools over grep for Java types, methods, fields, references, and hierarchies.
- Pass qualified names when you have them, for example `com.example.OrderService`.
- Address overloads with a signature, for example `com.example.OrderService.find(String)`.
- If a tool returns `ambiguous name`, retry with one of the listed candidates.
- If a tool returns `server_starting`, wait and retry after `java_status` reports `ready`.
- Workspace sources are searched by default. Set `inJars` or `inJdk` only when the question is about dependencies or the JDK.
- Use `offset` from a truncated `java_references` result to read the next page.
