'use strict';
// Exercise the real web chat display path without a server account or peer.
const chat = new AgrippaChat({page:document.querySelector('main'),t:(_zh,en)=>en});
chat.current = {id:'synthetic-math'};
chat.lines = [
  {id:'question',role:'user',text:'Explain social benefit. Keep this code literal: $x_i^2$.'},
  {id:'answer',role:'assistant',text:String.raw`Social benefit:

\[\text{MSB} = \text{MPB} + \text{marginal external benefit}\]

Inline: $x_i^2 + \frac{1}{\sqrt{2}}$.

Code examples stay literal: ` + '`$x_i^2$`' + String.raw`

\[\begin{pmatrix}a&b\\c&d\end{pmatrix}\]

Untrusted HTML stays inert: <img src=x onerror=alert(1)>`},
];
chat.display();
