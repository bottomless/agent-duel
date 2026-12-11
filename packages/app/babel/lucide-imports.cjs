const fs = require("node:fs");
const path = require("node:path");

const PACKAGE = "lucide-react-native";

/**
 * Where each named export lives. Read from the package's own index, so aliases such as `Home` for
 * `House` resolve to the icon they name.
 */
function readExportPaths() {
  const commonjsIndex = require.resolve(PACKAGE, { paths: [__dirname] });
  const directory = path.join(path.dirname(commonjsIndex), "../esm");
  const source = fs.readFileSync(path.join(directory, `${PACKAGE}.mjs`), "utf8");
  const paths = new Map();
  for (const [, names, file] of source.matchAll(/export \{([^}]*)\} from '([^']+)'/g)) {
    for (const entry of names.split(",")) {
      const [imported, exported = imported] = entry.trim().split(/\s+as\s+/);
      const icon = file.match(/^\.\/icons\/(.+)\.mjs$/);
      const target = icon ? `${PACKAGE}/icons/${icon[1]}` : path.join(directory, file);
      paths.set(exported, { target, imported });
    }
  }
  return paths;
}

let exportPaths;

/**
 * Imports each Lucide icon from its own module. The package's index loads every icon, about 1,800
 * of them and 30 MB, as soon as anything is imported from it, and Metro does not drop the unused
 * ones.
 */
module.exports = function lucideImports({ types: t }) {
  return {
    name: "lucide-imports",
    visitor: {
      ImportDeclaration(declaration) {
        const { node } = declaration;
        if (node.source.value !== PACKAGE || node.importKind === "type") return;
        if (!node.specifiers.every((specifier) => t.isImportSpecifier(specifier))) return;
        exportPaths ??= readExportPaths();
        const values = node.specifiers.filter((specifier) => specifier.importKind !== "type");
        const imports = values.map((specifier) => {
          const name = specifier.imported.name ?? specifier.imported.value;
          const found = exportPaths.get(name);
          // A type imported without `type`; Babel drops it once nothing uses it as a value.
          if (!found) return t.importDeclaration([specifier], node.source);
          return t.importDeclaration(
            [t.importSpecifier(specifier.local, t.identifier(found.imported))],
            t.stringLiteral(found.target),
          );
        });
        declaration.replaceWithMultiple(imports);
      },
    },
  };
};
