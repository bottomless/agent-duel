import { configureNesting, defaultNesting } from "../svelte/nesting.js";
import { parser } from "../svelte/parser.js";

export const svelteParser = parser.configure({ wrap: configureNesting(defaultNesting) });
