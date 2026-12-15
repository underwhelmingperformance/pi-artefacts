export function element<Control extends HTMLElement>(selector: string, type: new () => Control): Control {
	const node = document.querySelector(selector);
	if (!(node instanceof type)) {
		throw new TypeError(`Missing or invalid viewer control ${selector}`);
	}
	return node;
}

export function data(node: { readonly dataset: Readonly<DOMStringMap> }, key: string): string {
	const value = node.dataset[key];
	if (value === undefined || value === "") {
		throw new TypeError(`Missing viewer data ${key}`);
	}
	return value;
}
