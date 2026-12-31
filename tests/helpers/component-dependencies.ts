import type { IComponentDependencies } from "../../utils";

export function createComponentDependencies(filePath: string): IComponentDependencies {
  return {
    filePath,
    childrenComponentSet: new Set(["ChildOne", "ChildTwo"]),
    usedComponentSet: new Set(["ChildOne", "ChildTwo", "ChildThree"]),
    dataTestIdSet: new Set([
      {
        selectorValue: {
          formatted: "Page-Save-button",
          patternKind: "static",
          templateVariables: [],
        },
      },
    ]),
    methodsContent: "    async clickSave() {}\n",
    generatedMethods: new Map([["clickSave", { parameters: [] }]]),
    isView: true,
  };
}
