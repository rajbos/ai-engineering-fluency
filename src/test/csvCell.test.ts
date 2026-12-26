import test from 'node:test';
import * as assert from 'node:assert/strict';
import { csvCell } from '../utils/csvCell';

test('csvCell turns text a spreadsheet would run into plain text', () => {
	for (const lead of ['=', '+', '-', '@', '\t']) {
		assert.equal(csvCell(`${lead}1+1`), `'${lead}1+1`);
	}
	assert.equal(csvCell('\r=1'), '"\'\r=1"');
	assert.equal(csvCell('=A(1,"x")'), '"\'=A(1,""x"")"'); // prefixed and quoted
});

test('csvCell leaves numbers, empty cells and ordinary text alone', () => {
	assert.equal(csvCell(-12.5), '-12.5');
	assert.equal(csvCell(0), '0');
	assert.equal(csvCell(undefined), '');
	assert.equal(csvCell(''), '');
	assert.equal(csvCell('a=b-c'), 'a=b-c');
	assert.equal(csvCell('a, "b"'), '"a, ""b"""');
});
