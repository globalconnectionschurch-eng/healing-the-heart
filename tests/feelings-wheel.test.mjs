import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

class Element {
  constructor(tag){this.tag=tag;this.children=[];this.attributes={};this.events={};this.textContent='';}
  setAttribute(key,value){this.attributes[key]=String(value);}
  appendChild(child){this.children.push(child);return child;}
  replaceChildren(...children){this.children=children;}
  addEventListener(name,fn){this.events[name]=fn;}
  querySelectorAll(selector){
    return this.children.flatMap(child=>[
      ...(selector==='.feeling-slice[aria-pressed="true"]'&&child.attributes['aria-pressed']==='true'?[child]:[]),
      ...child.querySelectorAll(selector)
    ]);
  }
  getBoundingClientRect(){return {width:360};}
  getComputedTextLength(){return this.textContent.length*Number(this.attributes['font-size'])*.65;}
  getBBox(){return {height:Number(this.attributes['font-size'])};}
}
test('every feeling has a visible fitted label at phone and desktop sizes',()=>{
  const script=readFileSync(new URL('../public/lies-feelings-wheel.js',import.meta.url),'utf8');
  for(const mobile of [true,false]){
    const target=new Element('div'),panel=new Element('div');
    const document={createElementNS:(_,tag)=>new Element(tag),getElementById:id=>id==='feelings-wheel'?target:id==='feeling-panel'?panel:null};
    const window={matchMedia:()=>({matches:mobile})};
    runInNewContext(script,{window,document});
    const svg=window.initHthFeelingsWheel();
    const slices=svg.children.filter(el=>el.attributes.class==='feeling-slice');
    assert.equal(slices.length,70);
    assert.equal(new Set(slices.map(el=>el.attributes['data-feeling'])).size,70);
    assert.deepEqual([1,2,3].map(depth=>slices.filter(el=>Number(el.attributes['data-depth'])===depth).length),[7,21,42]);
    for(const slice of slices){
      const label=slice.children.find(el=>el.tag==='text');
      assert.equal(label.textContent,slice.attributes['data-feeling']);
      assert.ok(Number(label.attributes['font-size'])>0);
      assert.ok(label.getComputedTextLength()<=94);
    }
    const broken=slices.find(el=>el.attributes['data-feeling']==='Broken');
    broken.events.click();
    assert.match(panel.innerHTML,/Broken/);
    assert.equal(broken.attributes['aria-pressed'],'true');
  }
});
