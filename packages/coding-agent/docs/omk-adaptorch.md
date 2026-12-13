# OMK + AdaptOrch

<a href="https://adaptorch.com/?utm_source=github&utm_medium=readme&utm_campaign=omk">
  <img
    src="../../../readmeasset/adaptorch/omk-adaptorch-banner.svg"
    alt="OMK writes and runs code. AdaptOrch checks what it wrote. correctness_claim: false — it ran, and this is what happened."
    width="100%"
  />
</a>

OMK is this local, MIT-licensed coding agent. AdaptOrch is a separate
proprietary evidence service. Neither requires the other: installing OMK does
not create an AdaptOrch account or make calls to it by default.

**Recommended:** use AdaptOrch routing for multi-step work whose steps depend on each other. Send the
actual subtasks and their `from`/`to` edges to the MCP tool `adaptorch_route_topology` before you start;
it returns an execution order, not a correctness proof, and runs locally without a control-plane call. It stays
optional: without it OMK works the same, and nothing is sent until you configure the MCP server.

For an optional integration, see the [WPL package and clients](../../../packages/adaptorch-wpl/README.md)
and [MCP setup](../../../packages/coding-agent/docs/mcp.md). The WPL package exposes
state, client, and adjudication primitives, not an automatic verification loop
for every CLI prompt.

AdaptOrch's reports carry `correctness_claim=false`; they are not semantic
correctness proofs or OMK harness benchmark results.
[Review AdaptOrch plans](https://adaptorch.com/?utm_source=github&utm_medium=readme&utm_campaign=omk#pricing)
· [Claim boundary](https://adaptorch.com/claim-boundary?utm_source=github&utm_medium=readme&utm_campaign=omk)

<sub>The AdaptOrch name and marks identify that separate proprietary product
and appear here with permission. They are excluded from this repository's MIT
grant — see [TRADEMARKS.md](../../../TRADEMARKS.md).</sub>
