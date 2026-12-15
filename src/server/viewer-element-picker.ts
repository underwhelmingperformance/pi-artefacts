export const viewerElementPickerStylesheet = `#rendition-viewport{position:relative}
main:has(#pick-element[aria-pressed="true"]) #element-picker-status{
	position:fixed;z-index:2;margin:0;overflow:clip;pointer-events:none;
	left:var(--pick-status-left,0px);top:var(--pick-status-top,0px);
	width:var(--pick-status-width,0px);height:var(--pick-status-height,0px)
}
.pick-status-box{
	--pick-status-inline-inset:min(1rem,var(--pick-status-width,0px) / 20);
	--pick-status-block-inset:min(1rem,var(--pick-status-height,0px) / 20);
	position:absolute;display:grid;grid-template-rows:minmax(0,1fr);
	inset:auto var(--pick-status-inline-inset) var(--pick-status-block-inset);
	box-sizing:border-box;max-inline-size:32rem;max-block-size:calc(100% - 2 * var(--pick-status-block-inset));
	margin:0 auto;padding:min(.5rem,var(--pick-status-height,0px) / 24) min(.75rem,var(--pick-status-width,0px) / 24);
	border:1px solid CanvasText;background:Canvas;color:CanvasText;overflow-wrap:anywhere
}
.pick-status-box:has(> .pick-status-content[data-presentation="accessible-only"]){
	border-color:transparent;background-color:transparent;forced-color-adjust:none
}
.pick-status-content{min-inline-size:0;overflow:clip}
.pick-status-content:has(.pick-status-advisory){display:flex;flex-direction:column}
.pick-status-advisory,.pick-status-compact{flex:none;inline-size:fit-content}
.pick-status-compact{display:none}
.pick-status-compact::before{content:'Select again'}
.pick-status-content[data-presentation="compact"] .pick-status-compact{display:block}
.pick-status-content:has(.pick-status-advisory) .pick-status-labels{min-block-size:0;overflow:clip}
.pick-status-content[data-presentation] :is(.pick-status-advisory,.pick-status-labels){
	position:absolute;inset:0 auto auto 0;inline-size:0;block-size:0;overflow:clip;white-space:nowrap
}
#element-picker-status:empty{display:none}#pin-markers{position:absolute;inset:0;overflow:hidden;pointer-events:none}#pin-markers button{position:absolute;transform:translate(-50%,-50%);pointer-events:auto;box-sizing:border-box;border:2px solid Canvas;border-radius:100%;padding:0;inline-size:2rem;block-size:2rem;background:CanvasText;color:Canvas;box-shadow:0 0 0 1px CanvasText}#pin-markers button:focus-visible{z-index:1}#pin-markers[data-measuring]{opacity:0}#pin-markers[data-measuring] button{pointer-events:none}#submitted-annotations button:not([hidden]){display:block;margin-block:.35rem}#comment-target{margin-block:.5rem}`;
