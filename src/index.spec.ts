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
		expect(output).toContain(`two: { ["_order_" as never]: 1 as never`);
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
	});

	it("should add _order_ properties with // @xstate-track-insertion-order comment", () => {
		const input = `
        // @xstate-track-insertion-order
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
	});

	it("should NOT add _order_ properties with // @xstate-untrack-insertion-order comment", () => {
		const input = `
        import { createMachine } from '@rbxts/xstate';
        // @xstate-untrack-insertion-order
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
		expect(output).toContain(`alpha: {}`); // Ensure original structure is largely intact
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
	});

	it("should handle multiple declarations in one statement", () => {
		const input = `
        import { createMachine } from '@rbxts/xstate';
        // @xstate-track-insertion-order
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
	});
});
