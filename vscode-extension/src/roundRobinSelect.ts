/** Round-robins through each editor's (already sorted, most-recent-first) file list, up to `maxFiles` total. */
export function roundRobinSelect(byEditor: Map<string, { file: string; mtime: number }[]>, maxFiles: number): string[] {
	const editors = [...byEditor.keys()];
	const cursors = new Map<string, number>(editors.map((e) => [e, 0]));
	const selected: string[] = [];
	let anyLeft = true;
	while (selected.length < maxFiles && anyLeft) {
		anyLeft = false;
		for (const editor of editors) {
			if (selected.length >= maxFiles) { break; }
			const idx = cursors.get(editor)!;
			const list = byEditor.get(editor)!;
			if (idx < list.length) {
				selected.push(list[idx].file);
				cursors.set(editor, idx + 1);
				anyLeft = true;
			}
		}
	}
	return selected;
}
