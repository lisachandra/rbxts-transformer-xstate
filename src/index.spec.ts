import * as ts from "typescript";
import transformer from "./index"; // Adjust path as needed

/**
 * Applies the custom transformer to a given source code string and returns the
 * transformed _TypeScript_ code string.
 *
 * @param sourceText The input TypeScript source code.
 * @param fileName The name of the virtual file (e.g., 'input.ts').
 * @returns The transformed TypeScript code string.
 */
function applyTransformer(sourceText: string, fileName: string = "input.ts"): string {
	const compilerOptions: ts.CompilerOptions = {
		target: ts.ScriptTarget.ESNext,
		module: ts.ModuleKind.CommonJS,
		noEmit: false, // Important to allow for a program instance
		lib: ["lib.esnext.d.ts", "lib.dom.d.ts"], // Required for basic type checking context
		// You might need to add `types: ["@rbxts/xstate"]` to test type resolution if it matters for the transformer logic
		// For simply transforming syntax, it's often not strictly necessary for this specific transformer.
	};

	// Create a SourceFile from the input text
	const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true);

	// Create a minimal CompilerHost needed for program.create and transformer context
	const compilerHost: ts.CompilerHost = {
		getSourceFile: (name, languageVersion) => {
			if (name === fileName) {
				return sourceFile;
			}
			// Mock existence for standard library files. This is a common pattern for isolated transformer testing.
			if (name.includes("lib.") && name.endsWith(".d.ts")) {
				return ts.createSourceFile(name, "", ts.ScriptTarget.ESNext, true);
			}
			return undefined; // Return undefined for any other non-existent files
		},
		getDefaultLibFileName: () => "lib.d.ts", // This is usually "lib.es6.d.ts" or similar based on target
		writeFile: () => {}, // No-op, as we're not using this for emitted JS output
		getCurrentDirectory: () => "/",
		getDirectories: () => [],
		getCanonicalFileName: fileName => fileName,
		useCaseSensitiveFileNames: () => false,
		getNewLine: () => "\n",
		fileExists: name => name === fileName || (name.includes("lib.") && name.endsWith(".d.ts")),
		readFile: name => (name === fileName ? sourceText : undefined), // Return content for our file, undefined for others
	};

	// Create a Program. The transformer often needs a Program for context.
	const program = ts.createProgram([fileName], compilerOptions, compilerHost);

	// Apply the transformer directly using ts.transform.
	// This gives us the modified AST (`transformedSourceFile`) without emitting JavaScript.
	const transformationResult = ts.transform(
		sourceFile,
		[transformer(program)], // Pass your transformer factory
		compilerOptions,
	);

	// Get the transformed SourceFile from the result
	const transformedSourceFile = transformationResult.transformed[0];

	// Create a printer to serialize the transformed AST back into a string.
	// The default printer will preserve TypeScript syntax (like `as never`)
	// when printing an AST node that still contains those constructs.
	const printer = ts.createPrinter({
		newLine: ts.NewLineKind.LineFeed,
		removeComments: false, // Keep comments for track/untrack to ensure they are passed through
	});

	// Print the transformed SourceFile node. The `sourceFile` parameter can be
	// the original `sourceFile` for context, or `transformedSourceFile` itself.
	// Using original for context is generally safer.
	const output = printer.printNode(ts.EmitHint.SourceFile, transformedSourceFile, sourceFile);

	// Dispose of resources used by the transformation
	transformationResult.dispose();

	return output;
}

describe("index.spec.ts", () => {
	it("should add _order_ properties to createMachine calls automatically", () => {
		const input = `
        import { createMachine } from '@rbxts/xstate';
        const machine = createMachine({
            id: 'test',
            states: {
                one: {},
                two: {
                    states: {
                        twoA: {},
                        twoB: {}
                    }
                },
                three: {}
            }
        });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`one: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`two: { ["_order_" as never]: 1 as never, states: {`);
		expect(output).toContain(`twoA: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`twoB: { ["_order_" as never]: 1 as never }`);
		expect(output).toContain(`three: { ["_order_" as never]: 2 as never }`);
		// Ensure no duplicate _order_ (basic check)
		expect((output.match(/"_order_" as never/g) || []).length).toBe(5);
	});

	it("should add _order_ properties for setup({}).createMachine calls", () => {
		const input = `
        import { setup } from '@rbxts/xstate';
        const machine = setup({}).createMachine({
            id: 'setupTest',
            states: {
                start: {},
                end: {}
            }
        });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`start: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`end: { ["_order_" as never]: 1 as never }`);
		expect((output.match(/"_order_" as never/g) || []).length).toBe(2);
	});

	it("should add _order_ properties with // @xstate-track comment", () => {
		const input = `
        // @xstate-track
        const customConfig = {
            id: 'custom',
            states: {
                initial: {},
                final: {}
            }
        };
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`initial: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`final: { ["_order_" as never]: 1 as never }`);
		expect((output.match(/"_order_" as never/g) || []).length).toBe(2);
	});

	it("should NOT add _order_ properties with // @xstate-untrack comment", () => {
		const input = `
        import { createMachine } from '@rbxts/xstate';
        // @xstate-untrack
        const machine = createMachine({
            id: 'untracked',
            states: {
                alpha: {},
                beta: {}
            }
        });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).not.toContain(`alpha: { ["_order_" as never]: 0 as never }`);
		expect(output).not.toContain(`beta: { ["_order_" as never]: 1 as never }`);
		expect(output).toContain(`alpha: {}`);
		expect(output).toContain(`beta: {}`);
		expect((output.match(/"_order_" as never/g) || []).length).toBe(0);
	});

	it("should not transform plain objects without the track comment", () => {
		const input = `
        const plainObject = {
            states: {
                x: {},
                y: {}
            }
        };
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).not.toContain(`x: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`states: { x: {}, y: {} }`); // Check for original structure
		expect((output.match(/"_order_" as never/g) || []).length).toBe(0);
	});

	it("should handle multiple declarations in one statement with // @xstate-track", () => {
		const input = `
        import { createMachine } from '@rbxts/xstate';
        // @xstate-track
        const obj1 = { states: { a: {}, b: {} } },
              obj2 = { states: { c: {}, d: {} } };

        const machine = createMachine({ id: 'm1', states: { e: {}, f: {} } });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");

		expect(output).toContain(`a: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`b: { ["_order_" as never]: 1 as never }`);
		expect(output).toContain(`c: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`d: { ["_order_" as never]: 1 as never }`);
		expect(output).toContain(`e: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`f: { ["_order_" as never]: 1 as never }`);
		expect((output.match(/"_order_" as never/g) || []).length).toBe(6);
	});

	it("should add _order_ properties to createMachine calls when not in a variable declaration (ExpressionStatement)", () => {
		const input = `
            import { createMachine } from '@rbxts/xstate';

            createMachine({
                id: 'standalone',
                states: {
                    alpha: {},
                    beta: {
                        states: {
                            gamma: {}
                        }
                    },
                }
            });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`alpha: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`beta: { ["_order_" as never]: 1 as never, states: {`);
		expect(output).toContain(`gamma: { ["_order_" as never]: 0 as never }`);
		// Count total insertions
		expect((output.match(/\["_order_" as never\]: \d as never/g) || []).length).toBe(3);
	});

	it("should add _order_ properties to createMachine calls when exported as default (ExportAssignment)", () => {
		const input = `
            import { createMachine } from '@rbxts/xstate';

            export default createMachine({
                id: 'defaultExported',
                states: {
                    x: {},
                    y: {}
                }
            });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`x: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`y: { ["_order_" as never]: 1 as never }`);
		// Count total insertions
		expect((output.match(/\["_order_" as never\]: \d as never/g) || []).length).toBe(2);
	});

	it("should respect untrack comment for ExpressionStatement", () => {
		const input = `
            import { createMachine } from '@rbxts/xstate';
            // @xstate-untrack
            createMachine({
                id: 'untrackedStandalone',
                states: {
                    a: {},
                    b: {}
                }
            });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).not.toContain(`a: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`a: {},`); // Should retain original structure without _order_
		expect((output.match(/"_order_" as never/g) || []).length).toBe(0);
	});

	it("should respect untrack comment for ExportAssignment", () => {
		const input = `
            import { createMachine } from '@rbxts/xstate';
            // @xstate-untrack
            export default createMachine({
                id: 'untrackedDefaultExport',
                states: {
                    a: {},
                    b: {}
                }
            });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).not.toContain(`a: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`a: {},`); // Should retain original structure without _order_
		expect((output.match(/"_order_" as never/g) || []).length).toBe(0);
	});

	it("should add _order_ properties to a plain object in ExpressionStatement with // @xstate-track", () => {
		const input = `
            // @xstate-track
            ({ // Parentheses are often needed for object literals as expression statements
                id: 'plainExpr',
                states: {
                    start: {},
                    stop: {}
                }
            });
            `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`start: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`stop: { ["_order_" as never]: 1 as never }`);
		expect((output.match(/"_order_" as never/g) || []).length).toBe(2);
	});

	it("should handle createMachine inside a function body", () => {
		const input = `
            import { createMachine } from '@rbxts/xstate';
            const createMyMachine = () =>
                createMachine({
                    initial: "A",
                    states: {
                        A: {
                            on: { NEXT: "B" },
                        },
                        B: {
                            after: { 1: "C" },
                        },
                        C: { type: "final" },
                    },
                });
            export { createMyMachine };
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`A: { ["_order_" as never]: 0 as never,`);
		expect(output).toContain(`B: { ["_order_" as never]: 1 as never,`);
		expect(output).toContain(`C: { ["_order_" as never]: 2 as never,`);
		expect((output.match(/\["_order_" as never\]: \d as never/g) || []).length).toBe(3);
	});

	it("should handle nested createMachine calls within invoke.src", () => {
		const input = `
            import { createMachine, fromPromise, sendParent, sendTo } from '@rbxts/xstate';
            const parentMachine = createMachine({
                initial: "waiting",
                states: {
                    waiting: {},
                    success: {},
                },
                invoke: {
                    src: createMachine({
                        initial: "start",
                        states: {
                            start: {
                                on: { loadChild: "loading" },
                            },
                            loading: {
                                invoke: {
                                    src: fromPromise(() => { return Promise.resolve(42); }),
                                    onDone: { target: "loaded", actions: sendParent({ type: "toParent" }) },
                                },
                            },
                            loaded: { type: "final" },
                        },
                    }),
                    id: "child",
                    onDone: {
                        target: ".success",
                        actions: () => { events; },
                    },
                },
                on: {
                    load: { actions: sendTo("child", { type: "loadChild" }) },
                },
            });
            export { parentMachine };
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`waiting: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`success: { ["_order_" as never]: 1 as never }`);
		expect(output).toContain(`start: { ["_order_" as never]: 0 as never,`);
		expect(output).toContain(`loading: { ["_order_" as never]: 1 as never,`);
		expect(output).toContain(`loaded: { ["_order_" as never]: 2 as never,`);
		expect((output.match(/\["_order_" as never\]: \d as never/g) || []).length).toBe(5);
	});

	it("should handle createMachine with chained .provide() method", () => {
		const input = `
            import { createMachine } from '@rbxts/xstate';
            const machine = createMachine({
                initial: "a",
                states: {
                    a: { on: { EVENT: "b" } },
                    b: { entry: ["definedAction", { type: "definedAction" }, "undefinedAction"] },
                },
                on: { E: ".a" },
            }).provide({
                actions: { definedAction: () => {} },
            });
            export { machine };
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`a: { ["_order_" as never]: 0 as never,`);
		expect(output).toContain(`b: { ["_order_" as never]: 1 as never,`);
		expect((output.match(/\["_order_" as never\]: \d as never/g) || []).length).toBe(2);
	});

	it("should handle createActor(createMachine(...)) pattern", () => {
		const input = `
            import { createActor, createMachine } from '@rbxts/xstate';
            const service = createActor(
                createMachine({
                    initial: "first",
                    states: {
                        first: { on: { NEXT: "second.other" } },
                        second: {
                            initial: "nested",
                            states: {
                                nested: {},
                                other: {},
                                hist: { history: true },
                            },
                            on: { NEXT: { target: ".hist" } },
                        },
                    },
                }),
            ).start();
            export { service };
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`first: { ["_order_" as never]: 0 as never,`);
		expect(output).toContain(`second: { ["_order_" as never]: 1 as never,`);
		expect(output).toContain(`nested: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`other: { ["_order_" as never]: 1 as never }`);
		expect(output).toContain(`hist: { ["_order_" as never]: 2 as never,`);
		expect((output.match(/\["_order_" as never\]: \d as never/g) || []).length).toBe(5);
	});

	// TODO: even tho this is bad practice, maybe we should implement it?
	it.skip("should allow untracking a nested states object within a tracked machine", () => {
		const input = `
            import { createMachine } from '@rbxts/xstate';
            const machine = createMachine({
                id: 'parentUntrackTest',
                states: {
                    parentState: {
                        // @xstate-untrack
                        states: {
                            childA: {},
                            childB: {}
                        }
                    },
                    anotherState: {}
                }
            });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`parentState: { states: { childA: {}, childB: {} } }`);
		expect(output).not.toContain(`parentState: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`anotherState: { ["_order_" as never]: 1 as never }`);
		expect((output.match(/"_order_" as never/g) || []).length).toBe(2);
	});

	// TODO: even tho this is bad practice, maybe we should implement it?
	it.skip("should allow tracking a specific states object within an untracked machine", () => {
		const input = `
            // @xstate-untrack
            import { createMachine } from '@rbxts/xstate';
            const machine = createMachine({
                id: 'untrackedMachineTrackedNested',
                states: {
                    untrackedParent: {},
                    // @xstate-track
                    trackedNestedStates: {
                        states: {
                            nestedTrackedA: {},
                            nestedTrackedB: {}
                        }
                    },
                    anotherUntracked: {}
                }
            });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).not.toContain(`untrackedParent: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(
			`trackedNestedStates: { ["_order_" as never]: 1 as never, states: { nestedTrackedA: { ["_order_" as never]: 0 as never }`,
		);
		expect(output).toContain(`nestedTrackedB: { ["_order_" as never]: 1 as never } }`);
		expect(output).not.toContain(`anotherUntracked: { ["_order_" as never]: 0 as never }`);
		expect((output.match(/"_order_" as never/g) || []).length).toBe(3); // 1 for trackedNestedStates + 2 for its children
	});

	it("should handle mixed track/untrack comments on sibling variable declarations", () => {
		const input = `
            import { createMachine } from '@rbxts/xstate';
            // @xstate-track
            const trackedObj = { states: { t1: {}, t2: {} } };
            // @xstate-untrack
            const untrackedObj = { states: { u1: {}, u2: {} } };
            const autoTrackedMachine = createMachine({ states: { auto1: {}, auto2: {} } });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`t1: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`t2: { ["_order_" as never]: 1 as never }`);
		expect(output).not.toContain(`u1: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`u1: {},`);
		expect(output).toContain(`auto1: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`auto2: { ["_order_" as never]: 1 as never }`);
		expect((output.match(/"_order_" as never/g) || []).length).toBe(4);
	});

	it("should untrack a createMachine call within an invoke.src block if commented", () => {
		const input = `
            import { createMachine } from '@rbxts/xstate';
            const parent = createMachine({
                id: 'parent',
                states: {
                    active: {
                        invoke: {
                            // @xstate-untrack
                            src: createMachine({
                                id: 'childUntracked',
                                states: {
                                    start: {},
                                    end: {}
                                }
                            })
                        }
                    }
                }
            });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`active: { ["_order_" as never]: 0 as never, invoke: {`);
		expect(output).toContain(
			`src: createMachine({ id: 'childUntracked', states: { start: {}, end: {} } })`,
		);
		expect(output).not.toContain(`start: { ["_order_" as never]: 0 as never }`);
		expect(output).not.toContain(`end: { ["_order_" as never]: 1 as never }`);
		expect((output.match(/"_order_" as never/g) || []).length).toBe(1); // Only for 'active'
	});

	it("should track a plain object within an invoke.src block if commented", () => {
		const input = `
            import { createMachine } from '@rbxts/xstate';
            const parent = createMachine({
                id: 'parent',
                states: {
                    active: {
                        invoke: {
                            // @xstate-track
                            src: {
                                initial: 'started',
                                states: {
                                    s1: {},
                                    s2: {}
                                }
                            }
                        }
                    }
                }
            });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).toContain(`active: { ["_order_" as never]: 0 as never, invoke: {`);
		expect(output).toContain(`s1: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`s2: { ["_order_" as never]: 1 as never }`);
		expect((output.match(/"_order_" as never/g) || []).length).toBe(3); // 1 for 'active', 2 for 's1', 's2'
	});

	// TODO: even tho this is bad practice, maybe we should implement it?
	it.skip("should handle nested createMachine with explicit untrack on outer and track on inner", () => {
		const input = `
            // @xstate-untrack
            import { createMachine } from '@rbxts/xstate';
            const outerMachine = createMachine({
                id: 'outer',
                states: {
                    main: {
                        invoke: {
                            src: (// @xstate-track
                                createMachine({
                                    id: 'inner',
                                    states: {
                                        stepA: {},
                                        stepB: {}
                                    }
                                })
                            )
                        }
                    }
                }
            });
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).not.toContain(`main: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`stepA: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`stepB: { ["_order_" as never]: 1 as never }`);
		expect((output.match(/"_order_" as never/g) || []).length).toBe(2); // Only for inner machine's states
	});

	it("should not track nested objects if parent is untracked and no inner track comment", () => {
		const input = `
            // @xstate-untrack
            const config = {
                id: 'myUntrackedConfig',
                states: {
                    s1: {},
                    s2: {
                        states: {
                            nested1: {},
                            nested2: {}
                        }
                    }
                }
            };
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).not.toContain(`s1: { ["_order_" as never]: 0 as never }`);
		expect(output).not.toContain(`nested1: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(
			`states: { s1: {}, s2: { states: { nested1: {}, nested2: {} } } }`,
		);
		expect((output.match(/"_order_" as never/g) || []).length).toBe(0);
	});

	// TODO: even tho this is bad practice, maybe we should implement it?
	it.skip("should track specific property if explicitly marked, even if parent config is untracked", () => {
		const input = `
            // @xstate-untrack
            const config = {
                id: 'partiallyTracked',
                states: {
                    untrackedA: {},
                    // @xstate-track
                    trackedParent: {
                        states: {
                            trackedChild1: {},
                            trackedChild2: {}
                        }
                    },
                    untrackedB: {}
                }
            };
        `;
		const output = applyTransformer(input).replace(/\s+/g, " ");
		expect(output).not.toContain(`untrackedA: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`trackedParent: { ["_order_" as never]: 1 as never, states: {`);
		expect(output).toContain(`trackedChild1: { ["_order_" as never]: 0 as never }`);
		expect(output).toContain(`trackedChild2: { ["_order_" as never]: 1 as never }`);
		expect(output).not.toContain(`untrackedB: { ["_order_" as never]: 0 as never }`);
		expect((output.match(/"_order_" as never/g) || []).length).toBe(3);
	});
});
