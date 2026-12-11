const GRAMMAR = /^\.\/grammars\//;

/**
 * Loads each syntax grammar where it is used instead of with the file that imports it
 * (packages/highlight/src/parsers.ts). Release builds leave imports to Metro, which ignores
 * babel-preset-expo's `lazyImports`.
 */
module.exports = function lazyGrammars({ types: t }) {
  return {
    name: "lazy-grammars",
    visitor: {
      ImportDeclaration(declaration) {
        const { node } = declaration;
        if (!GRAMMAR.test(node.source.value) || node.importKind === "type") return;
        if (!node.specifiers.every((specifier) => t.isImportSpecifier(specifier))) return;
        for (const specifier of node.specifiers) {
          for (const reference of declaration.scope.getBinding(specifier.local.name)
            .referencePaths) {
            const load = t.callExpression(t.identifier("require"), [t.cloneNode(node.source)]);
            reference.replaceWith(t.memberExpression(load, t.cloneNode(specifier.imported)));
          }
        }
        declaration.remove();
      },
    },
  };
};
