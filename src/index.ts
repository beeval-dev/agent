/**
 * What another package of this workspace may import from the agent's package.
 *
 * The package is a command: a customer runs it and imports nothing. The one
 * thing shared is the egress proxy, which the agent uses as its list of allowed
 * addresses and beeval's own worker uses to keep a browser off private
 * networks. It lives here because this package is installed on its own, with
 * no other package of the workspace beside it.
 */
export * from "./agent/egress.js";
