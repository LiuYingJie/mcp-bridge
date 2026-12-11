/** 保留Excel最后一列的验证规则，避开ExcelJS向右探测XFE（16385列）的越界。 */
export function preserveLastColumnValidations(workbook: any) {
	for (const sheet of workbook.worksheets) {
		const model = sheet.dataValidations.model;
		for (const address of Object.keys(model)) {
			if (!/^XFD[1-9]\d*$/i.test(address) || !model[address]) continue;
			// 等价的单格范围走ExcelJS的range分支，不删除规则、不裁掉工作表范围。
			model[`${address}:${address}`] = model[address];
			delete model[address];
		}
	}
}
