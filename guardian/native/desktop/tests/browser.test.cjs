'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {pageAddress,visibleRect}=require('../host/browser.cjs');

test('preview navigates to web pages and explicit development addresses only',()=>{
  for (const url of ['http://127.0.0.1:8080/a','http://[::1]:3000/','https://example.org/club?x=2#section']) {
    assert.equal(pageAddress(url),url);
  }
  for (const url of ['about:blank','data:,hello','file:///local','custom://app','https://user@example.org/',null,'','https://example.org/\nrow','//example.org']) {
    assert.equal(pageAddress(url),null);
  }
});

test('preview must fit below the trusted chat header and within window bounds',()=>{
  const box={x:760.25,y:121,width:523.75,height:580};
  assert.deepEqual(visibleRect(box,{width:1290,height:800}),{x:760,y:121,width:524,height:580});
  for(const bounds of [{},null,{...box,y:4},{...box,width:NaN},{...box,x:-1},{...box,x:760,width:4096}]) {
    assert.equal(visibleRect(bounds,{width:1290,height:800}),null);
  }
});
