import * as ts from "typescript";

/**
 * Checks if a specific leading comment is present on a given node. This
 * function looks for single-line (`//`) and multi-line (`/* ... * /`)
 * comments.
 *
 * @param sourceFile The source file to read comments from (should always have
 *   .text).
 * @param node The AST node to check.
 * @param commentText The text to search for within the comments.
 * @returns True if the comment text is found, false otherwise.
 */
function hasSpecificLeadingComment(
	sourceFile: ts.SourceFile,
	node: ts.Node,
	commentText: string,
): boolean {
	if (!node) return false;

	// Defensive check: Ensure sourceFile and its text are available
	if (!sourceFile || !sourceFile.text) {
		return false;
	}

	const comments = ts.getLeadingCommentRanges(sourceFile.text, node.pos);
	if (comments) {
		for (const comment of comments) {
			const currentCommentText = sourceFile.text.substring(comment.pos, comment.end);
			if (currentCommentText.includes(commentText)) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Checks for a specific comment on a target node or any of its "statement-like"
 * ancestors. This is crucial for handling comments placed on
 * VariableStatements, ExpressionStatements, etc., that apply to the expression
 * or declaration within them.
 *
 * @param mainSourceFile The main source file being transformed.
 * @param node The AST node to check.
 * @param commentText The text to search for within the comments.
 * @returns True if the comment text is found on the node or a relevant
 *   ancestor, false otherwise.
 */
function checkCommentsForTarget(
	mainSourceFile: ts.SourceFile,
	node: ts.Node,
	commentText: string,
): boolean {
	let current: ts.Node | undefined = node;
	// Traverse upwards until a logical block boundary (SourceFile, Block, ModuleBlock) is reached.
	// We also check the SourceFile itself at the end if the comment is at file level.
	while (
		current &&
		!ts.isSourceFile(current) &&
		!ts.isBlock(current) &&
		!ts.isModuleBlock(current)
	) {
		if (hasSpecificLeadingComment(mainSourceFile, current, commentText)) {
			return true;
		}
		current = current.parent;
	}
	// Also check the current node if it happens to be the SourceFile (for file-level comments)
	if (current && ts.isSourceFile(current)) {
		if (hasSpecificLeadingComment(mainSourceFile, current, commentText)) {
			return true;
		}
	}
	return false;
}

// Define an enum or type for tracking state
type TrackingState = "auto" | "tracked" | "untracked"; // "auto" for default behavior, "tracked" for explicit override, "untracked" for explicit disable

/**
 * TypeScript transformer that adds `["_order_" as never]: N as never`
 * properties to state definitions within XState machine configurations.
 *
 * This transformer supports:
 *
 * - `createMachine(...)` calls.
 * - `setup({}).createMachine(...)` calls.
 * - Plain object literals explicitly marked with `// @xstate-track` comment.
 *
 * Transformation is skipped if `// @xstate-untrack` comment is present.
 *
 * @param program The TypeScript program instance.
 * @returns A TransformerFactory for SourceFile.
 */
export default function transformer(program: ts.Program): ts.TransformerFactory<ts.SourceFile> {
	return (context: ts.TransformationContext) => {
		const { factory } = context;

		/**
		 * Creates a `["_order_" as never]: N as never` property assignment
		 * node.
		 *
		 * @param order The numerical order to assign.
		 * @returns A TypeScript PropertyAssignment node.
		 */
		function createOrderProperty(order: number): ts.PropertyAssignment {
			return factory.createPropertyAssignment(
				factory.createComputedPropertyName(
					factory.createAsExpression(
						factory.createStringLiteral("_order_"),
						factory.createKeywordTypeNode(ts.SyntaxKind.NeverKeyword),
					),
				),
				factory.createAsExpression(
					factory.createNumericLiteral(String(order)),
					factory.createKeywordTypeNode(ts.SyntaxKind.NeverKeyword),
				),
			);
		}

		/**
		 * Recursively inserts `_order_` properties into state definition
		 * objects within a given XState machine configuration object literal.
		 * This function handles both top-level states and nested states.
		 *
		 * @param mainSourceFile The main source file being transformed.
		 * @param node The object literal representing the machine config or a
		 *   state definition.
		 * @param factory The NodeFactory instance.
		 * @param visitor The main AST visitor function for deep transformation.
		 * @param context The TransformationContext.
		 * @param inheritedTrackingState The tracking state inherited from the
		 *   parent node.
		 * @returns The transformed object literal with `_order_` properties.
		 */
		function insertOrderIntoStates(
			mainSourceFile: ts.SourceFile,
			node: ts.ObjectLiteralExpression,
			factory: ts.NodeFactory,
			visitor: ts.Visitor,
			context: ts.TransformationContext,
			inheritedTrackingState: TrackingState,
		): ts.ObjectLiteralExpression {
			// 1. Determine the effective tracking state for THIS specific node (object literal)
			let localEffectiveTrackingState: TrackingState = inheritedTrackingState;

			// Local comments override inherited state
			if (checkCommentsForTarget(mainSourceFile, node, "// @xstate-untrack")) {
				localEffectiveTrackingState = "untracked";
			} else if (checkCommentsForTarget(mainSourceFile, node, "// @xstate-track")) {
				localEffectiveTrackingState = "tracked";
			}

			// If this node is explicitly untracked, we just visit its children normally.
			// No _order_ properties are added at this level or deeper, unless a child
			// explicitly overrides with @xstate-track.
			if (localEffectiveTrackingState === "untracked") {
				// We still need to visit children to allow for nested 'track' comments to re-enable tracking
				return ts.visitEachChild(node, visitor, context);
			}

			// If we reach here, this node IS being tracked (either by inherited state or local @xstate-track)
			const newProperties: ts.ObjectLiteralElementLike[] = [];
			let statesProperty: ts.PropertyAssignment | undefined;

			// First pass: Identify the 'states' property and visit other properties.
			for (const prop of node.properties) {
				if (
					ts.isPropertyAssignment(prop) &&
					ts.isIdentifier(prop.name) &&
					prop.name.text === "states"
				) {
					statesProperty = prop;
				} else {
					// Recursively visit other properties, passing down the current effective tracking state.
					// This ensures createMachine calls deeply nested within other properties (not states)
					// are correctly picked up by the main visitor.
					newProperties.push(ts.visitNode(prop, visitor) as ts.ObjectLiteralElementLike);
				}
			}

			// Second pass: Process the 'states' property if found.
			if (statesProperty && ts.isObjectLiteralExpression(statesProperty.initializer)) {
				const newStatesProperties: ts.ObjectLiteralElementLike[] = [];
				let order = 0;

				for (const stateProp of statesProperty.initializer.properties) {
					if (ts.isPropertyAssignment(stateProp)) {
						const stateName = stateProp.name;

						// Determine the tracking state for this *individual state's value object*.
						// It inherits the `localEffectiveTrackingState` of its parent 'states' object.
						let currentStateValueTrackingState: TrackingState =
							localEffectiveTrackingState;

						// Check for local overrides on the state's initializer (the object literal itself)
						if (ts.isObjectLiteralExpression(stateProp.initializer)) {
							if (
								checkCommentsForTarget(
									mainSourceFile,
									stateProp.initializer,
									"// @xstate-untrack",
								)
							) {
								currentStateValueTrackingState = "untracked";
							} else if (
								checkCommentsForTarget(
									mainSourceFile,
									stateProp.initializer,
									"// @xstate-track",
								)
							) {
								currentStateValueTrackingState = "tracked";
							}
						}

						let transformedStateInitializer: ts.Expression;

						if (ts.isObjectLiteralExpression(stateProp.initializer)) {
							// Recursively process the inner state object, passing down its determined tracking state.
							transformedStateInitializer = insertOrderIntoStates(
								mainSourceFile,
								stateProp.initializer,
								factory,
								visitor,
								context,
								currentStateValueTrackingState, // Pass the specific tracking state for this inner object
							);

							// If this specific state *should* be tracked (not explicitly untracked),
							// add the _order_ property for its *name* at this level.
							if (currentStateValueTrackingState !== "untracked") {
								transformedStateInitializer = factory.updateObjectLiteralExpression(
									transformedStateInitializer as ts.ObjectLiteralExpression, // Should be ObjectLiteralExpression from recursive call
									[
										createOrderProperty(order),
										...(
											transformedStateInitializer as ts.ObjectLiteralExpression
										).properties,
									],
								);
							}
						} else {
							// If the initializer is not an object literal (e.g., string, identifier), just visit it normally.
							transformedStateInitializer = ts.visitNode(
								stateProp.initializer,
								visitor,
							) as ts.Expression;
						}

						newStatesProperties.push(
							factory.updatePropertyAssignment(
								stateProp,
								stateName,
								transformedStateInitializer,
							),
						);
						order++;
					} else {
						// For other types of properties in 'states' (spread, shorthand), just visit them.
						newStatesProperties.push(
							ts.visitNode(stateProp, visitor) as ts.ObjectLiteralElementLike,
						);
					}
				}

				// Update the 'states' property with the newly processed state definitions.
				newProperties.push(
					factory.updatePropertyAssignment(
						statesProperty,
						statesProperty.name,
						factory.updateObjectLiteralExpression(
							statesProperty.initializer,
							newStatesProperties,
						),
					),
				);
			}

			// Return the updated object literal.
			return factory.updateObjectLiteralExpression(node, newProperties);
		}

		/**
		 * The main visitor function for traversing and transforming the AST.
		 *
		 * @param node The current AST node being visited.
		 * @returns The transformed node, or the original node if no
		 *   transformation is applied.
		 */
		function visitor(node: ts.Node): ts.Node {
			const mainSourceFile = node.getSourceFile();

			// Step 1: Check for explicit untrack comment that applies to this node or its direct statement/declaration parent.
			// If untracked, visit children recursively but do NOT trigger `insertOrderIntoStates` for this node itself.
			if (checkCommentsForTarget(mainSourceFile, node, "// @xstate-untrack")) {
				return ts.visitEachChild(node, visitor, context);
			}

			let nodeToTransform: ts.ObjectLiteralExpression | undefined = undefined;
			// This will store the node that *wraps* `nodeToTransform` if it's an argument (e.g., a CallExpression or ParenthesizedExpression)
			let wrapperNodeToUpdate: ts.CallExpression | ts.ParenthesizedExpression | undefined =
				undefined;

			// Step 2: Determine if this node, or its argument, is the target for transformation.
			// Case 2.1: `createMachine(...)` or `setup({}).createMachine(...)` calls.
			if (ts.isCallExpression(node)) {
				if (node.arguments.length > 0 && ts.isObjectLiteralExpression(node.arguments[0])) {
					let isXStateMachineCall = false;

					// Check for direct `createMachine` call
					if (
						ts.isIdentifier(node.expression) &&
						node.expression.text === "createMachine"
					) {
						isXStateMachineCall = true;
					}
					// Check for `setup({}).createMachine` call
					else if (
						ts.isPropertyAccessExpression(node.expression) &&
						ts.isIdentifier(node.expression.name) &&
						node.expression.name.text === "createMachine" &&
						ts.isCallExpression(node.expression.expression) &&
						ts.isIdentifier(node.expression.expression.expression) &&
						node.expression.expression.expression.text === "setup"
					) {
						isXStateMachineCall = true;
					}

					if (isXStateMachineCall) {
						nodeToTransform = node.arguments[0];
						wrapperNodeToUpdate = node; // The CallExpression needs to be updated.
					}
				}
			}
			// Case 2.2: Object literal explicitly marked with `// @xstate-track`.
			else if (ts.isObjectLiteralExpression(node)) {
				if (checkCommentsForTarget(mainSourceFile, node, "// @xstate-track")) {
					nodeToTransform = node;
					// No wrapper: this node itself is the one to be returned transformed.
				}
			}
			// Case 2.3: Parenthesized expression containing an object literal, explicitly marked with `// @xstate-track` on the parenthesized expression itself.
			else if (
				ts.isParenthesizedExpression(node) &&
				ts.isObjectLiteralExpression(node.expression)
			) {
				if (checkCommentsForTarget(mainSourceFile, node, "// @xstate-track")) {
					nodeToTransform = node.expression;
					wrapperNodeToUpdate = node; // The ParenthesizedExpression needs to be updated.
				}
			}

			// Step 3: If a `nodeToTransform` was identified, process it.
			if (nodeToTransform) {
				// Perform the transformation on the identified object literal, starting with "tracked" state.
				const transformedConfigObject = insertOrderIntoStates(
					mainSourceFile,
					nodeToTransform,
					factory,
					visitor,
					context,
					"tracked", // Start with "tracked" because this path means it's explicitly tracked or auto-detected.
				);

				// Update the wrapper node if it exists, otherwise return the transformed object literal directly.
				if (wrapperNodeToUpdate) {
					if (ts.isCallExpression(wrapperNodeToUpdate)) {
						return factory.updateCallExpression(
							wrapperNodeToUpdate,
							wrapperNodeToUpdate.expression,
							wrapperNodeToUpdate.typeArguments,
							[transformedConfigObject, ...wrapperNodeToUpdate.arguments.slice(1)], // Replace the first argument, keep others.
						);
					} else if (ts.isParenthesizedExpression(wrapperNodeToUpdate)) {
						return factory.updateParenthesizedExpression(
							wrapperNodeToUpdate,
							transformedConfigObject,
						);
					}
					// Fallback, though ideally this branch shouldn't be hit with correct type guards.
					return ts.visitEachChild(node, visitor, context);
				} else {
					// If there's no wrapper, the node itself was the ObjectLiteralExpression to transform.
					return transformedConfigObject;
				}
			}

			// Step 4: If no specific transformation logic applied to this node, continue visiting children recursively.
			return ts.visitEachChild(node, visitor, context);
		}

		// Apply the visitor to the entire source file.
		return sourceFile => ts.visitNode(sourceFile, visitor) as ts.SourceFile;
	};
}
