#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Salt participation-once navigation repair v2: offline, self-contained, backup and restore.
Usage: python fix_salt_once_navigation_v2.py [--project PATH] [--check | --restore [BACKUP]]
No accounts, network operations, git push, or dependency installs are performed.
"""
import argparse
import base64
from contextlib import contextmanager
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import uuid
import zlib

BASE_COMMIT = '3766bad7ea30dec94868aaae504dc12d6f49bb04'
PAYLOAD = 'c-rlKX?GJ>w&-7}bmz6Ci!5WvXt(19gzn}p2zfwv-?bb+Q<lnh1zDw5Nf@`U*1`#c4K^kTVII>=85lwmaBKtrrQ0RhpZE)J59gdZr&O{{lD_@=E%mxLSXHOau+N_NKKqRS$}eTxD`hwDxBGU!{5#jl=h{cSoRiOd=>MwI8voURGw78Z`14oo?H0Ya3igQOTXrF5dAVF$*2`B$3f8c5$jaMeUZrdubV}}^>*OqZ$aV{U*~&XZu2=Z8U4l;WyAKM`*HGChmBw=IhsORo+BWJ8v<*A?qEoVbrvx3e=iPyJ^<De8n%$mCq2QF#Fx($;+EwT>^FhHmRP;(^E9>EKyLP<SziZ2$ZGY(Bwb$ylIyP;D|8+$hZTYYME&KLu-}U}JY_vK0e&6;jyWsimfe)Q*IWt&toWDBBaVxPg(P?#TeAB9?qF?OXvUU4T>}%XAI)$8D80xeV!Ly^m+{Y{De@LXQV#z7mCGngdF3sJ8=OcD0JIs%lZ%hZrF45x;3YJxJ?A#dlQaiH{9AALegYM99nOoN;&)3eL<4&^PNHOn}og6lQ@+i1JU7I|O&22Z&4{v_E{QWKNw^BGz@J0)w=j(GTUroPQoUGrTsNMTw<@gMY^<r@fKK9FAv8cM7xD2loRyADsV5N{P!xmXZH+vxI4Sbj;<VagNr&t~aP;5+D<2ax@XeD2P_tt;^w^bf1I^Lj#zh3F?wh|tJIDxPDvv;i5Q?T@MrBr~K=A1#d;N-ewH_*Hn2kE1))qC}YdQV>f@>)sWp99XA1>^Q6O7`fxcG-sYCHl3$b50fzKeyG(jp5G$@o!FRn&=bjvBaJqwDT1Q)+yKD3xo8TK-ge)q`LSUoIZaMKXrOXZL1#?s*O+{aY{qZR=Zrz!-qf%Nxxth{b8?+W97@X4s3d$ft!Ep0GGo?;Y3{vNO^h3Cty_EJYuwj6`?G=3gHnB+DjeuMaPzp%_+c;fXrgm#xxL=X$DCj&PGt8Qz(~Q$4}~grqnES7<a=!g-Sl3!tsGJED0^~7421*{Laby@hym;Gnq`>yEMMw(W;`SYQy&Na*Ces;wJvd&bv9p7_0jo_|I>CW4%`y8E{G&*WXbnJ3~$>S<D<tHF+`Cz;%2;wf9Be&~4IATLUTTTOTlKQ;+7e0eWU<4iTsZ;9vSVCVq}Zhq6m0_n?E5Pa<NZt+EaHSf<hNK~Kgn+hqoP!p-HK1a_!TkiN^vS*Q+T7)rqbHaFmveBil<($*O8Ti#=_>S1@V3==tI{V!`14Y<+jvD!K;V9s64If<frd)qqF)<)PU`hz~h9~;xqSo}f%%2ujTA8%)7#4aY2y*ZdeZmf@%iZkkjkvCZQ6xj0^{)schg}}b^6y4nJLAlTSUmb@{t@h(TW7YjJ>t#snbcXDFQW9HQ2+kcjv39X2`5vK*6W)}zHm9xE)7IO48MlzlS8_lfj6ABZ43c6h#fyUP)bjx+?-hpponj;)Pa+xv|9<Bd+_KZqW#m(>_qAFQ6A+Em8oOe7Ucs?Tj$htK@DX??`}Nb7bBNZ9NZH$`^FI^S89n8*6!NB5<a!7v#Vp=Uf%Mr3{G>cw@<w6sQEPjt<du?%<vX7)Pdy5*oUUCzUYk4%QaZTwg|*{dt9JRT`i=X`_irYc&GYX6rQ(oa=ru4NFwA!xq*Ls9FD$4R(ZnQ+R9_1DdBLSs$%b;FsgPX*Q?pzYvR&}cZ+S>qNMWcv3{N&}P+U>tssP_Ia?_B$=(AqeV4@O(p>vuaeg%^Pg$viDzz>rT87M*>7nd2f{iK^?7~>ZWOx_|OWb9lH+Zi3a!s}Lj050j2f!(DobHkMMBrc6J4H0Aqs4lRIsu~0I&fSIlm{l&>pkxBaCq2j-1d&q6;d2<k@3L~9Rq)C%PzBf-qC#b8*m4Ta$QY<ZB|zn2FQ4<<hrJP}Jqzk_Mqk5PB#C1Pa@1&ro;J`)cStAERr7WiEB-KVPelG$jVN4ubfb28sy6j3n0y$_K3IPCtbXyx%9X3ZlW%Khe+(`^46dAev3Lm(I+*=r<?sY6qwPZTY(k$|uL9Bu@CfH;@Ms|0N*<Z?cy$#O!`@0t7XIgeo6m16lp{)o&>@(Dr4m6Rra*v6#IY)DEtLa&ul=^(A+?ler~1=dbSV%D%;L7Ze!!qDsBDj*{bOele?Y$;az;Qg0d|xJB?0KR?4kmg9kvTY@Jlglz%{U4EC2+GN6UuYcBo6&x8B>mPb%>USLdJ$w2*Z&)*k0C6}N<V2(56M3133pvU3M*XoQ1<5P~NoZo$r5B!@H9Gw=>j7pVbEiY75=*<0Il)<^{fDd1h+8gN3R4aT<7@W?}VDD<;5R;F?1ebw`JG1p`XROnKUDO6|1{5%7iD?kjjnL>F>nHYq4!&c@Nde6_P2LXQ+NE&bD#<*vVAEzyQ5CPL2K}=;n5E*HDig!?;5Pg@)0srUzGNE3cSepB4X@0(TZ((WvM(vv$wa*_0UtA4NTwj_yBjm!9NBlO?bReY=@j&+0a3p(cbf{qRF3@AMq3U1Gubg|7&=nm4qBsJDy(~L>2vmE^FkBL>x{^I)5-S=<FiAAV`_b0!_h3K!4|XKFbb_`?`6DezSNm0mjV$N#H?WT7`wxSsp9lBO2Or&CnwtUMQ$KU}#o{y@oVBStz-bbaf$>;qb-`Hwxp((_88DiCHR}urgB@jOBndMn8Iu^VCUgVq75Y>&KJ19ygYUMKO7<AA3;H*SP2yyJ{nF{+@;uMJHghewGTUs@Vi&L@<{tXq2vDK^G7uVXI|Q9<1EW)Ecp(57w+YGZTr$;5kO1KW6zmR;C42YMpJs<3qQzsa<Gz$BqeaJnh{;zPER2v)osnYMCjdvDfu_+B_xK&dr6NbPh?-4si!YT%LrvIw(ktE(-Sioq$dw72H`Y!28w-)fFLjt}pJ|VEO~`7B72n?uW}gV$xV{)H&IXGg1#@%FFhocc4Ow_TQf#OBUmx@mG1CT=5H!IEp}NJV&9EaDSn1{f0bG&hu0WGeb&~YwhxC`WBI7b4b)lNIi=;~>n{`kCGRL+HV<2^4Yf%gd8Jf}8Uu72dtF-ki;*#igbVrDvjRUdRx%WM{P~Pc6*Huv3yb&vr$+YY4MdVi`_gb#XmaDSms%*I`|E*k=D3y6lq%s;yNj39MD(zUgG5;U(fuaSnW#_*B_qP0L$M3i7+p+t-{y%N%1fl9!&LQCAC<#XFBJ3}qSP6J4FoyxaG(W=bN8R!;_2!c{XlWuXqk}19?SrmI(O$xC$-+YG3e9;ORPr8csO09N+*qIF_C0&yUs(92F6q%5uzhD2bgHphZ)CgJWMjJIHDqteJ6125_HK^-Cw=546b=^Fx}Za`TknKaA@DJzLEYSa#e7Z3!cv%CxBs8Eo)13AZFsdkgEk!FLMqkFo>GRo@HB99U4vD6;$C~u33WyMEM@h`4my<;66etMN+WjO{cGq8E*b{NA@ns#KX*^&Pzs&C#-lM~O6as^ngQY+Q$Kq6pH54<jl0(AijSS&E8U8`8mwR4t<6q%Z8d{#$w!Db_G+il2MDclv9AY=MRGUjMCUJh_=)h?^Fwyq^YbzN`4~W9&<2u@0l~k<l^^<FHBc2};h>s!g&tjnzrB4L_R5XMjZFXh2L`xJ)-HGjH*4p2<kra@B>AH)CF#FEmJKxF0=+orJ~>*(FXr8HGSQz%(Mkm!z7z?<;%I5Suvn&GA9ROo{1f<U)VXhBNf_d4M3#tmzpEh#u$DhR;=-qI)jTxqAbb{82VW5)0VJZI43{9>@k;17I!GqZgE1MLxLZ3sfgadP&z9!q>tD`;8M!n!v;6VXrG=xx@p~&*E~o~&b5=~a8UiX0bRFw+T|-F;=N!=+;WI))4JFC<BKm50M^Ae)p=TeV$(;ZTk>9|d{0spp9>(mFSTXI=%9;C1bEnu%je(co*rWPa6A`}=F?8-3c13ioO~hr-M?~#{rZEy#ZZ8U4(}N)eYKp*(VGv0-;dT%b=~#hHLxgBts)hrAkjoE_1(RO~lMm5l|M?_?0G2J*OKxZmUSun!61sP@9vJLy0ok@)$PNR;C5;ET78*tt*hgO88yd@4e`J%26ePBTebFWCqwok<d{oeY2V`A=QxqCO^28t#n7tOTbX-EEP;&AxXpX$jZk7}`KNDgkbhVe?bX!|JAXOX09IH|s{n7$o8b5M#z8)t7C9?sTq<SX9{(CHg3VDnaaH8Hmv+oho;u>khC1V0cj?e&@!#;voX@13$SN0HNFjBR9wD5k(D>|j}SO#byPm@bqAq5Ec%^28P1O<sSX;LZSfxd(gG<~5)CDB(-1W;0Sr&N4ppx{=j%_GI1OfvMypdLKnkj4gBlZ9=Inc_ZJn5KJ)r#&3BGS*b)md1A>O_`5b6yx%^Cs>`<Ky-^SO^TAljUNq<iEm_3kI}z0#ux~jJcdj4y-F#I*a?^ijmT>hOBbrM_Xxdh->-}SDQOYEgfHecI_wmv6QT@yhTRF<4a^OD0JkX<Zk$+CXy%nAP~N6+JmLYlWaSQr;A>bneHNPJDFv{$4grx7fj`1*!`_KjM30D@X_^6GpxJk)h*2r8A3?9v(&v>l=f2Kq!rmvCL$u-kBtj2s=gZ(v0ztk(bc7R0!1wepA?!~*atDBjkBY1---2;GijJ~*BR<Lww8nV@SH-Lp7hF#wM|9X|CI?SXOWP20XngVx08sm&TRi{e5-&t<4#2kja(WtnLP;5Nx!m@bPRn4%zq;C)4wE<7>4B32Eg$T9jJ0+G6sx)c5}VOMAN?Yk91&3j0^2EVC+ksfmPXl~b8{ewecBS;OU1p)FU{PLpO780R(^=!K3!q^m&pxjk{zN%l-LHjewbTEJ=<V)L`MBd2_@P}Ee)=mY|%8$Bt#MBt(}(2^hhf{N{{#l`{m^@Rde2JvV%w#iSal#jYKD`ri;~*O0;z<_{Pt;s(JlLfbO+NP`&~?!3=_;T^_a=OFL1M8bsk*Fr~HSk;t`t%%%wwCNu%6ZG%*y1vk~+_%LKLOo5bXXqix8rK~pj*w!DXdN=k(O({F~p`B&5FC+*iY_f@qS{yt|5yfWYASO-kdeB66b5#<k-LH<TJ+*p3(Dfv$>EP+7!M9iCtEhk#ty25h*v6h}=dQDbl-keBNo79t+(I((kHZrNCv=d13a-SwbpOxF4}up<PiN{+?|0)w6bGz=A<LExJYUsDrk1BCgC8G9S_1sEHkVdDTBu!Le6e`()p5B&)&0COT2lr?Bbdv;e&^l&`?l=){q}vF$iVW0+BM0RunU+f0oaHPB0I+7?{~JFuawrxZ_%RSp@jJpsD>nbyW`x;;TO!603c%cu~k20TnfKtZyh-$IEt2t3(@2I#vr{m2ge@SgK<1+SuTMPG+%Bhf>Gh*)a$SV&1d*Z=rcq%-<XIQY5<CcrJs`6$Gal?4iwHZ#f(J`66~H`CbfRp2DO{iQJX`O?Y7ANVLpjEm0b|sNlOTn|B~||**q3E2R+`ya0w+OL8rduyU6ASP@-q^r~q+%I?S68`=qq15I!^ymD|+h{az#rC)d2emTcB3Dyz)cLp^n>@oR1%KaXu<Bw2~q(Q!amcm3fe9e~vf%0c6EsnPUAS#!9pM$SV<FdsyepO=)Vrr)0I>0EyBr1tGc%a4!N&OQEb%)s+1z^VU(WnDk)nie!_ciAUuObD}yT6vDGJjYg^V=K?GmFL*Xb8O`~w(=bRsd<jov=w^-+jo4_{Tt6<t7ORk0tU8I<{bXn8QAM(4>;v*pq&?t+{i<*?L?xa>MfeBm8LAQupf0KoYO0Lo3`!VwQI|J?_wHZZ(`Ig^*bnsv^_vw2cMgoms=S0<QudpeEAlCaLymSi#!((QGX^y*?7VNSE?V0KA8l%!}l;Wg)V$Ii{i3evJ1Y=0%O1dGr|QOrR<R}A5p(-`v*9M$jDAA0zy!Ss0<A`pxl7kFoa$X1yaOz+oh<0TMECHgJ`KndE57`y|CB2LG*|na}I&7kn>mH)=-R<Dp|nNq*ug+guyDmQgp(njd^O>5mH9w#-&Kr0ty&{$(F{%AJ7A|lV4MdY~J(9g&FGe;>|GFNaX<#ynCh7SE?|?1;9khVQ+v>b_uqclw{Bgd4}}M)Pc3p$VEuMy+VPkw&s%S`PJH~Td13yy%#JVj!G*6OC~xOHI0<62aCZ#_K#cb|6%Qs4?tbS<6+_`m<@#C_;@4?;06jQ&PdX%2p^T4Vje72a;W(k>p$8<i2T_t55EtD<$|<t1dcFVcH!?1Ob31`2#F<&?lWxgCfA0Tsg?N7UtshN8>n~qVZsx8lk>+cFfWhcP993vnN*MvR)m@=Q1m`tTrz34vt)WA4Ory9{azSZ_ackg6mtJt_~*?BV7ulKd%-Rm!QSy-oIFWC_*eH`Ho#@SfQx2Al8XuUr@B9-2{&zn!l#YXCh-!14Sz~@kvoL;%eIkRClO^ReGs3<!-bg$J5C!@1;L|aY}PJkhpi;puZXkcwUAJz;h=SM;7UO7_p0BjMic#D+<{6jHhhoc7hzMKWYI>>6bVk0>`}~YqE{KrLPi|rp9X&6nw3T(n&UH6x9m~*C)nbdvbWP4bxPZ87}CU10B$iHjDGd>(C7HK7EX3qyHw9uIfUj7N1f?0YfBp=dAhHdz;n^w7CFgb$asV{!?sA~lmw(uyx2rDB`|Qo)RdY4r`twog}R^+P9#6a7(XR(J=qJ`!P#d7Q<yoWlxY}N#fj`UkJ*Y*gu8|o++pNcQ^OoNuc>A4#y;sFR|=j;jo|YGk{Wdg>Bfp^78!&b`y-^J<3BhL(NJH3{u)=;*n-zci8^v85sg4;NkvACC53RV2KmT=1Q{6!%syr@n8aXwC~#2zz0ok)qV5}-A)-1pkK$cZM?LeZ+U1$x#Esy>-IX&JmLEK@fLTE=)fbDC@i2O^IHjQh`^xzQ%O2?#?Y81)h#R1080kWQ0{>BO<nShUG4MWYLOfE!P#khV(1|D7SqBN+$Rp8kKx-lY9yd4{2%t*w4^m}GYFT-@Dzh&XS7<Jl4%+#syb3vj5XBf)Y|vE%57!1%Mo?r(IgUPAg^DFVX=->G^IaV3#wcfoMyE?rGgd5;1u>i{wkR%J(Bwus&aO#7Ytmo?`mCkByjZ-%a=X6pS?%g&^df)!bZKs;cK%eT*o5cebFQyxd2wnkhBkC)jeu$g764}UJDdxmrDgG!=$&fEVwBcz`(uS{=&bT!iD&}sWu-9*BHugU6fk}<=%p>+9Ri|FTSD>gj+zTq&FRQ(Gxh+6TjO-(rG*9L6Y5ly9tEtF^5_m5_5IHF_CtsM+D1p*;NuKNZ@m)QIEd9F?XdnrS@_#GSo?d5-LH;21*F42?%A=;152_14U)8sRP{Gb_o3hTZf;Y2D_ms;UPHsYT^Q=dGi8qNtm}*Y+Vn?diXg)Uzz7RUThLp%lR%k?IHD9u?D9LU*Fm|Kstzg&@^lO9Zg`%klQeSud<j1hXNvF#5_9NTP<@r0gRal1KpXY^6Ew6jVUAoJk?8Tjpgf+1ukk38W=rdGWMD8AW3+2Wte`=cn!<(+La$>ja}=q+yvs!CBz2}^2H}(Pg2G1)7%mYnm)m~O;d3w4Rf0YR`<(tot<|Hn8Hy)X^)ZOxLQkvgvE+<+2c6YAh1Er8BvwcIGegQAwcYYBXRL5!tQj+6lL6RGS{Q9zX188piviHa-Wtd>>_V{(@s-r}wcMCEwSPU}6!X$;BUU(iOw+*Xl-5i##?!YZDu`j?kpce)+vydy30pe?q)4mnLLpkuwuqCYsYn;^D$H4LKS#e?Id?D84{AuEOpjX7l%mCKpRG93N!aBP)g^u+4>yb<jzKcgkFtbsa5Rit20x7Fk(e-wQ>`|jGBF8x?yIZ8%`1Y31Puci<QOE$%F`puwwcRt9J8T+|5vvdMUs%qN;WC_1x^{hGZ>}*Nf@<$CB_vVlUexu5}wTXY$ljLQ(v499)4oQj3U9${vfsCahxTxM<Ebm{G-wR4MhX@(nL6ja{+QX6#2viJ9bQpu&S02(S;FIc#^e2oN)p_{wNf@veqH!Xa^lWGG^y7s2fH^GuDnla-LE`eAdgepNvt$=hL)4AI>&vB)u{)*h3C^Uq3vvdRG0wAb*j5`A~*9Wi$DtcJ?8jt$2PWxOBC4`5O^weExO)=$#jf)3tNgYu|m&hs^6I9@h>}#Dz6}qMBe*QFFN+AuIWk*WMcw_ll4lW0ydIWW*IZPH2~wuhT4obq%I72D<5WunjqFOpd`%$%DH7HK@Q4_aMKB>jm5LFhar68_8$TNT!3w_{co+CK=gaLSc_DJ<*D`w4yDoXiF>F(u%gUqAjgxODo#aing?(Ev;xvE85bEwzQ%xt!PUt+R}=)w4yDoXiF>F(u%gUqAjgx%P$&j!IGc2cPY!xQ;lJ!i=2S4F#9tgbsRFUR9z%GVXsQ_Xx&lq9-B6&O~8*g5J<P|8~R6=<pH=$qb}A(<pNDPXV3<e@U;%JUM0^J3`R>XR^P%Z2M1lR;zQ>#7mT3Oa?}zmkzBLnR@bKptVFpzm7;|1a8=fc$cxrkDRR{hkUWHW-pBx80BCrbXvC^{`~`1y8C>nPep(p+r`6d+4z}92)mBLBUmMbDcFL$k^~qN`WTaOoPaDVH(o}RjE$fJ;)hX1pSvM%nUijz%+O%GTrD@>HtXPWD+EhjaAG3WF=&LGs<jj=?!b3S1Jwl3TmPFStYY3~DeesU}aE{58QSfQKYOyS!<P|kN{U>Xi*iTA1oz2NbbcW_ZgO?jg>a2**yX^9CX2d>}+z2L|uavnpwO8ycUUjXSXY<Y29#`9M4BH7~pN^r@SwBB5d2eX?dxbv|7Y)G<3jodyzu(0p=I|#p&N~in3~{3{lxCtKiY1)=OAJaQ$?mI$=SZE7)m$L-f?{E!EQznoUM^lU?11KiTtS7f;x%3!BZSdP$1?dizrV@?Gx7kuXi9n{ttGdm+{rV9HNhm}mIL#_VYDYkBMBC+K%|2~cQ3N)hn}6NUx}9=u@8LV9$-<Tdk=XYYP&Resab_qZtNIZtWZ02EJT9#c$LGvGMs6)FwO<*9ch|2huiq;)m3a(%W9KnSr1#D|9WZRDKg2~^TG64tiD6s5)`%CH#eAtY6_XA@PUG|$7!Qe@>IaV!6HsFblZuwo$S18`{>9dB~6xZ0XCL*fkZiOj{-P5Z1jqyU8I&rC0^7`5$FUufPoLz`iRsMKJ?T!0(?n~U&^t9orwf76%iRYh{x1p!JdwTXJiNPr%^ad;E%w4g-sD9qse%>s?s=iS|5juhE6LXoVMtq5eL&dtqv@W(ZC$SQhitlH7)8SMCeo-quOQc$@^G_$fp81q%mVH$sCnYu=Bo0nl8K(rDiclL+&<f5zrP(Kw@pLoI5z^P^DS|4;JYoxzFh&RI&#zVTs>82~xR>;%7s=8X3!YwfSLm0bUgyi7HYO{7n@qgZ;2VD!xg{P_pC>kufu&0;~4{uyXUV54w3J=VnPN<SHdwE0-SH_X-NkV>hUlGVJCxSi>HbBGb5^Idy}RsVQ(t5vA?mFV#@%iUe1(<MoXjW7%gFEH1QDlG>Dii>nB^el*YI-V|Q;A|r0huh>MCp1-Id;0tRUZ7;%*^g0(GVd8pC6UB!TQBG`@dWi|R>Wz&OQJM{nxl>$&N)@*PA|)pQkrjmvk<k{gOMIll-J`%~0aeR}y)U$KS=wKxB2nf)QnHH{$%$SO(_Yb(;ym&SAbA^*DrwbeHLNu(cO}8b+{Q9$T{ZeAt!Q+-8j4@Um8P11?cU8`YKCh>)n-pG&EMoG700Krjue%f!l2cI33yVw{1w-)s9!vSPiF2bIk<9sCYb$%Z3i$AoD%wVqEoGE;bsHQvXWXPu_4+f1{s?4CQ7fR)`9@v*2Io9xoT}iH)mEpzFU9#h@*JH<-4`Hx!UAxa18HO3LgBp#(EnQDP-j%q%m|ZVRB+wA_x})(yCX6#e$j_bH&OzH;*jMpMqWD$u@Y0;xSWQS_LEPz>QZ(n<{e=g)d}wl8=YJ#F&gq<@MbMKRfwuE@Mn{?)cGOCr?rAI67!L$L5pz`4bYj7B`;;iK+Jkd~Cb)PqEdBN;kRb0HpQ+h!4vi8E}UxZh4HKgAO@>wXjs>6mqzU>M5SC3^1a_B~qjs77*?{d8rzfs~3T6R?gIlksA?NU83t!;_pf+X?LTbXxtddU(;s0hp$d+%30!zD>g5N{O}?cKc?DQ=w<~LN1V{OF+v&sT+XmNw%oJAE$QsieWRveF^d{U*2u1)rV?azI*q}9gFc&*fu6i9CqefDb&4MuzNJO{z$;{`@tYJY=hh?1no`U9P&on}#AQR9H_c<U2hzKi3F{O0nM;e}e^|PAo1M?&EnKMnf_*hI0;(YFT7FE_o6{-*=6HTxR>4!@3fv3S<bj6S4AWFJs=PPGA@l}4t*L7JhPV+?Ds$4c{yx>B>=r=r1_+M1JxsEix8!H&!jVqtyB<r)n^2Zf6faUBvT9!55Z)xg(~c=BXgF5FVt%1kj$Z<25nW*Ro(_vO6}M1{O<Q4^PZOJ|Z&6#23k`Ng3JjXCPBR+C@!4h?Tyz6z$mV7R-iY~A&5A}Ch}$F+O;(YhGNWgMXXivEM7p&SRLJ`Mb5cFLM793rx%gRdYzB)Laxu~v{}h`C4cNXeQ)3NdB5HYz>#&QZwJw!I+e~dWm|2+d9;?#F$sg9cBbE2Vh%CmZwCvS*OJRd~DQcUBpGHct><ljkXha+JJ{EVHF@iYxu8gTzODfF_%E&v_3(T)7LVFuK)Oq$Qh3Ux!$KgS``K`<H?Lp+ye3JraKoelmMaSoD4wbC|51lbN=`+eS6?Rdf6P1A4(@^%&c@@o*v@S`tDg+v(mTu`xK3snGEI56te(8Sg`tjh&Bd)nA>yc06^{{6jt{k4Ko&1v9BvNrn)kaa)*n+Ae5lm}`bxpM-2ji7We~3Fm!?_Jqn3j3W@_j6Rs^Z~HIy&QF9geFX3r@2dizD}GVs-r~<}-O$Zz63)>dYE^riqTWriXl0EiH1Oj7%2oYK2vCq?yhZt%n^y@t>feHIcGWFfoNR&Vrve+pK2hiJlH20(9+RLSCnJ07FMe=9GcZW)GubCF+`E+5pRgw79v8uJXynQh%eMRHBhkFXC9J-TNE*5X802)9PAg^qe%<GHc4Gs84Sg&!ON2#R}?D<b#&2?F6Nh8jjrt8@`DZjoXX^u<YgCN~rvD#<`xTgu;Ult4iWVD_xUJKTY(-im}MOA+b>|j*vx`{Ia@76a6EuATD1J72m(Sn!tpw){}WXL8{3t!VME%--Mw6L|wspvSq||6{7-0YIjHX+7Nl`9kz)lxar2fqiuWyovg+PMY!#Tz41STe(T3O167TQMU>=t<c^vX&HYeKqTYy@f}?XLNU9MN^pJEMTU-TEdP1Iw7m|rFH2xV$O2PY5o?oedexWw;MR0S53oIw1uBrz7uSV}fQpD43@+|edr$-(wHNt|;DcfARm_9>J9L+Fi8H!5fHbz)CrRsks*d>RFfRX4vnq1H%WUCY+?kWthrq=<B)pu;wwT5wA1-T7Yhv|AB#M5Q@u`o{A6S9G-d8l<g@wv6A=#^EHN22c2e-8Pq$EBd%HXncdr&OWSKU;CBNzNUJ=6Gp`vA6*yFNmfxlO_s>0Z`r!bjjpI&ZT3OC6r5ITh{14G%@1GFs*1=FP}#=s;irI?;Gz1(&CtyqSExbidbPM!5-VQpq5lDID}rMAJvMlv++NZaF{kP08Gc+uasW>BB)l%Vk>2_m9p4MS!|^&wo(>bDU1K2ltruIlEuzAN&fGj*(k0*UFBX%gTd+Bk!sA)*j;eiP<9gj5g~Z;P?^)lA%lY*c+80yzli$Eqe$cnjdVy<MW@y@SW#>R@E%hYw8L5W-pl8#L7_*%yg}fNWtwH9<Y}>DnHaneQ76uWq)ap;*np4Ha=DG{K5cq4nq9;hi(D^_gKHARDiPJHX2-S?U0aE+twh&WqH8PBwUy}FN_1@{y0#Ks|4kEJ4SjE&`eZ9Pwv`;)N{($M$F`DVTgkEi&dISx7;ZhHIMvFSZDq{1GG<#Dv#pHTR>o{AW44ts+sc@2Wz4oRW?LDvt&G`L#_a#^8M9^?PfA5<#~ajqnNGM$B~Q+v*+Y}qTZXr3Yv-1&+js7b-aVJm>VxX3t*WQUT?+AEN{Ji!*35fM8)%jmIf`-JsY0bjlC8p4Ufez%6v>=Zlz75efDC}6Py3K>0XmoUe+5v)-*&kIFI*odN^TN=7;F6Q#WYWaTB3R{UF?zO)Udry87)E|vrY02?Bq7pY;PW~3b1pzo!$_vvfIKLstXLTY&00pdGoppkqIcF=FtTV_+3VSrZvrb=s!y0bs}Zw5MF^bRzxpOg3DZ!$A)Hr%p8oOPBOGHT{Ov;KV|K_gVvJB@k?<JV$FhocUt><xmx?u+~L|cH~M;C9cNf(4%&IT84PUIG7eVGxO`2Ln@ja%NDBp8adXu^3%-FFR`;8C6d)Iqd#DmyL*Vo<ohS8ATwg~k_Mk<-BZ^aCjW9cvRH@{d&gXc4u#R+Y7s_dIEg$B-(%lvESDZ>I?_F^0LPblDR%Mx^5=l3u)rcvXnM)|jZNs|?6@JO-0|RZCtS0J+Wx~w4zHkhVl76f$Exe^H&T}EG%Lp}O@Xp7B4(Ty6qq-w4?{6|F1>bF<)|9K!k&^t765BVuzEN#Q*DqJXKW46YZHHL4b{`FIzRdgUw$?&(wFgG^b@6?iPx$-W!R!;9<>d913pW#y^xSaQhn%w7b7oI!zoncKS0R~sEjlU~>#_`-A_lq&Ql%vfGUDPK`E%6&W67{?^iY*dL#I$xGIsaF%@95s#sc#qgwToc^8vz;)n*1bieZr$44PXoFB^%;Nnj-17=xs7VfJ6@?g>taQnq6V6!cMvt7i1eDAXn<*fAct0s*~;)g~9Ipxn^zLZFe;Qk)pbijR8m&LHFN2Ywn!B5zFdmVqS}E5XrQ!R+5&EKcG*Q<SVz`yPOD7j|Lg-1ot!)3p<~g3~jcEc0S<N}I_qM5;ZE=gleh_`TZ9eRiJL&)hX{gxJGum7I%Ikv~LonaOMojB#2x>Tg}ZWH1vBPyz;nm-@{BZUGcQGwJQ0BpISUi6)n3bw*i%eutKBd<bKkB|&$Cx6!EH-znN<j8gvUsVeQSXPwJ;aY^Tq9Cpz(zPf*WeSfWYRh&Prg1?-%R>)t!CkS?=Qz-z|rpdUX#VTpIfLD9B?A+JCciSJfzx&6X+x!32(P?=FM^|#tW*UKhU?0$f?PFeL1#Aq|v-vWJh~~q*SgOpi_XG<zki*9qlR{G1OUDp&Wtz!M-P<5_Ib_Rw9E@X&z6D+FRc|m`GJIlu&i2thPu_J5l;b0MY6=vnyTClAegq{nkroa3qH5Fw6AhQ<z%oGJC?-|L{X3R^)`};rJ2IR@XvyKsJFQ;sA0uq3$o&+=I<RxT;Zx-i_v)8&Y8!<*u(T}%=;SBHs*?%4b?@>NEOF)dEK3HCA1psVy?le>2ds$mD`2Ci9{{5?ZsmDpDDMr}`F-S><bbOOigX^hgr91>HHU$0C2Bv+F5j69F5Jb)#hC}S>51hhcWc*=*Y7=Bx$(ow8DPBAz@L|%J_iP9{bAp}_xD;$b0_N;kJQdStWQl^+W?VAoc8UxAt#|-Mp#rA{Pl2Vev-#**enwgW}`4A2QLo~5q-2|7mEPkice<|fWgvX1Q(WOqebC+WMQ;d3M0tE+J_xL{$W0T=BqyK{HQ$!pE}IL1q%!JFJtY-Yh&=Tn3990C>kBUTR4E3ets4hr;HRCy0YXLd{LU*3Eqf|xUDvspeq5<ylcb5gl$BkZ3jCj#ODrfIS5d}{6d*bl@>IOy+kf~rp?FaO_6K%Hdt^=b6=@#6~QS^6xJ|{0;+h%su9KhmFO+-R<oReJJHo=+tkx!qjt(0x=sHu?4_Z#kZj!zp9wdg_5m6T@>pslvVgB>FXegQL_&KTx)&H;p?Hn}GDeM$rts>n0rk;3IA609DH}D0XR-=9l!m~II+v0f%gLip0iOcJr_xs5_T_De@-|7#{fHZ&B9FI92i`l;z>d^WbIu{uFd7z4dfyIwokXFEIjr7jc;2d8cAaTZ26ep_dw+-S3T_;smtOPz;~*X7q0g?y13x71#7E|+eQJqKPGa=vzs#O33j|Xruarkv&qUX{PGMit<KG!Gs`4WDXn$kWoslrn6}JI7rwm<MbX_!i6?^rb`>HP%F9i>;EI;_%dUZS!!K}7#R?kF=ZjZGeKH&5dEAmoHW2o-Oi6yG4g}g}-zcwE>H03P8NK<;)(A3Ct<S#h;*otk!ONJFs+grO;3q3!iCu47|{{7ge@t?yx_%_$<(_Hf}6+rgKV6jeibc{5D_+&HlJ~o6;S<f;*NQ=hlH8Iz(WV0}^hHi47l%9suj#!jxWPRR#!@T7*q8}P@Q<ECY&F`CL13kiuQ;mFI`XI%fjj_y;BNg$Smvm^u75;K3{yQaWj51~wNoXFtS?>u4Lsn6P9u>a>`7Zp!##Q5SI(gU)FehrAFsGp6a|R5te1zJa$bHtaLeC5s0j~%0ZsgW6s7*>zuaW*6!%ov7H#E-pjH)9(4INvSdX3m-2G%3oRSeh_--o=CKKvWg=feHL^pVE?qkbey1=Q7*jP-@d=xL)E@`)8-p&0EGGt(G=3QL;8MmAcFR+UIW)3%97&jViQ@;p8rN7!PK!A$Jjk7wqtTzj#25#YpWgu(sk+T>~A?Kp#K`>W%jSw~{*=;NiQ7uX4e-l=Q1>X%QlBMSXe=WYeh&+U)oaKz)dwF+Npj0VN%fvg}l$rh=aC*Aeq*UljrSRKF?2A^BdtSI=P;t#){uSomG&qO22aXT|YIlQB+TgDa|(9ou#LI4`xFNa4)7rLe16e*yi-agcr%#CO=Y?KH<_~T(+k-0aiGWTj{7G5k)0TO{+)=6~je0h-7jq04yM=~-uT|bMXaNS;#w=o-V>eK5XXyRk-{LWYlZolx@l3iAtJj<qIu=r6hH%AazLv&R48zy~KD?l`Ex~I}cY%m=Y_N#WSQdz1M0B;4rTLJJ^0K63dZw0_x0q|A;ycGa%1;ASY@Kyl46##Dqz*_<ERsg&e0B;4rTLJJ^0Q@Bb;NkHhy%UK=+QFY@RYmE8P0=;s8CoOsIc)pM{i=d#XBZV{2v+x}))}@Xjzi}sYv=BOlnRc|2eY39Q#0%>=0lY)7B6y5%KFz2RAfZe+2XQWda12;SwKP@&<svp<L-h}$AZ~M>xt{Gy0|pad}>{Rqkl~<LiCmIRZ3ZrFEH8UrNB44>}K0ap3OM7a^(WpbSo2|EkAj%L2W|q`i+&ZrU?;)`&YpX3@$$mE<H<Nu0XW+oXfJlTD!gowxLW4h@>?{%V9>))vR>`^TM<T+H1gv<uATgB};3kz*Ie#Xr*GbQZZVo7_C%{Rw_m-6{D4k(MrW=rDC*FF+|CNvg4O2mEk>A?JtAR8mbj=ov()64QwlNA_`v4>BQe!QibgUJsA!7NxKh=%a)Dwi;^>h7k-rf;CTmpm1#jAjd)0KW^2&N-}hX;@5#u^P(>Ixob+eA6ixJqTrg%{Q5Lz2%yEZ?f!%;&0K#?1*%~_O2|>ae&sMtvB;DwQh@bKr*)6MOsI1kYk)^`IW7xyOQ_!!h5iM#Aze&Y~UqiJ`7HfouZ-$N-s{EX`?5&;FMo=xu3!{4Vi+0K9eiLu@zm~vGF--${#9DlLuQ25A<Zg4=Efz0UAA9+nyv0o>B<Q7W5`<q3*We@u1`}rZC4oN@eBWHN0yv%4=IC8EkviDv#yaHbm|E%4I`17ct|~M~wf<{U&w|N^Sn>bav--s&D_5=tPrj|4{Sj@&E9a;-tEh=+SnZ->%m;-sxnBirapT%N^zw>J89=01V+ajj+{=JLmfVMS77OM9%7I|TJB`qeP3w6ct5)B}QPN^NQzA75i8tf?rGn~a)XoOw@2&pVu}Dl@JId6t-frHJG>ySlXwn6n=4sO|rz_m>KMWzhJ<1<;k^M7<58J+F^Hmn;n>OKLjSf3pQFPQTIRr>=gnZ}l(vO1{_UV%{r*R;uZiy%^CpLi~dM&yX`dTPTX={@(iZrFXjJX7$l~cn=psN?lexo9ZjWRA+lYp79=zdV+P^;i1hIN%zCx;;KutEJW01_nn^Lxc8ee0oMIp``|pO({Zvb`DtXibf7y#q<bk&|+^DL{-7Cs{<$7c+-AelE(SQ`PCrnEq@m6&CIZ@n*#JeH4zlv4TC~W;r#@^+6}iqpC-&mDC-Jkq>xM(E}}c?4=2cAkS1KC<fu%0M@tO3c<Q6J*`eEdCVRX^n#y6>4jJY2Hs0ZGZqT4k_$$gTxP+kluOVg=M37FJkSNkZnyq!FEBnE+F~SYu;e<0Tz;%M$skpAn_~CnfT81<v0Ui6mp<#uL_SKxNAbYn^2Xtp)H2O>f}XnfOYCCI#0y?|`%ht@A$e?y@;rIl1*i<DzcXV4<b|OyBd1a-k+fng78^U{z&gsMSp1dw0wlyyl7g(nBpkikb7vC}Fr#=ohEcS2FlQn6C3h)&PEpk=DJP(p&Xt3Tk+^JoEK<Z)r&gOym5dudio?z(Wv*pUSbQ36R(aio=#Ek(eBmpLm8h}3rmglyO`$!q(~?VR1gjVlsMG-OVGor6vG*{e$_VVcAmX^KE}{gBk!E2=l9FW|O_@<#!Ei%+=%ry$mNXLEOZ8{qT-fVs9JFC<8LrUaS}FLIqPREEkO0W-6nP1QSA+fl1-9)N&FZJGDndzbG^M0eQ~vb}4BjxNqPHfaYS83j?L{kZk9n0cnnsxNV4)}?x$Xl^(__R@&MO1hmYh5#p9yq+DPht~o9RTqGg&k6uheT2Z@=9SKi9>rV&Ez6ygJ~F`6xtEN|}qJkM${CG1H`;4bdQG9fdUzc!{YW8AH}%?G|2&TMJ<0P$~40Q^0Nvd35V3&4-1#yZ{B=KX%FWy~0bVG|g9(cr!sOO1zff6|H4RfHL=16VW%8wq7?r1U*n*ZZICTN~805OU&bSF%NP5K@^UjB7Cv|@K#xXikq``yz5I`1sD$vfw@%#`xK3@qLZxv(js2tW!88nN-P&xQzVR6k^iG>=<ozb50~cV>tD{dzno-2S5S`SD#;TNCZA6RS5DWiAAjkdl<n@KIgKQ5iEe{qkLq7dL`4&ASesN*5MntuM|fB)IfGatR5!c)G}v3^VPp^dny{C@E;pxraqq>t>1Zv2<XbJ`SVBiSUZ5}`zWw(4xJLs8!-oxs*CuF-otargY-Ew*ZVS1<c0kK^Y5V}B?4g3^1EchRBF4pVeQ^_xC=85Wa%teKmlJMPO7eVfcmKXEdw#!tpYZ&GiPgUJbf*6FemCGuJNXZjMp5AuwPEz`-qgIs%0~;e>x;4PBT(b3XSG{#rJo)&A1Ch)xn$@U)a6fnw+M0wW*1!)-$eAoq&Tc@%U4B-L<jT}#KILA&+3=`h7K$|o`kSYMLE~%9ni*@y+}_I22#HLh!g%ht=MdND@lp+BYrA@xY{^AQ^CuuK_fQf>a+x*N;9qFr59;<+Nf8xfM0MF2}+DlEu39Bb7A?xgGAgw8m`%eF~#27x%RK+h^wzqP^h>`yHpT45K(kWBX$8k0=ydZN&}dtY*)(O2<bNil^kVuJH8VU8k#dGJ8Tz*$Q{%hxd-koVso!cohEY2O^5bWyXK}t<$sUI-~N`i8gKsS&>!npe~1@);ssp-y_NjI+EAL0m32q{FnTwK`BaNW(es$Q_crmH=66CvgFfX#`+10i*QD`gM35zI{pa4@?`2s3atFtf+$`c`Qc3N8)&U{tdP#L%8r{UQi<p=QRvITmL5A9TDk8;qFkO-4AWV8k*%|4yD7_ZjQr60W6xPWXceBVQ$pdNYU`n;aED?TE)tnxy<xPr#K}icU>r(Oyu8l4p>Srcpf@*B`Yewd5WbJ&OviQX{Q5e()oXnO1{<&=+T^$l!DRm~bfDu%d_v}yroRrF)HoQm<!30^#M3ylH#)<XD5tPl|+2D{6E_rbXBYIFnozM`6DAA1~(GjPkF5@<@>QO5~v4|^ur#oCF*3sWY$Dtzk?@DbZ)QO^ZUh=)5)rM?#?M`iTesr@@b_DPgMdXN)l8-x<DOO<i(7-&Y1P@qYh+JpcP?BH6{x$Cu4%6CBep+9+BCo(AreR!a6nA562)%9uXjf>^@WMobUYB+^qNQ%5?utDu*SN^Y#ZPpzUFf)Ox{YE`dn+FEj9wK#UNttxIFCGH9|+@Qt7S`tk+bGmQ!u|y*_Agcuz>Db=oH8>;&b{Ju4IFDcos>}r|TEQ>{MhLCn#uJ8(N;m;yASQLyHVkbx2OQ3E4&^!1~H&fObwX?~MVJyTnWE9uG>$(-jUMt{~SU-uGEdqzx9JM|6<cNWQGI{S;lKXW=Rj(4`bHiDSJb;8?@PRWf4Fa{xN_^bThP2znducWsJ2eKGn@$+(3mZ6xw^HEGJKvRG3ly!~VIYW;`JI+}LeOzsK?b!?hluY{!mv`C1Ip%n(n8bTID+eJ(n^-2c@^MH(C2Z7~+c@MtO_koo-PI&VO;!w_Wlt&zoO%I`S1SGP&>^Ylvvj=_xk_d<5&q9@^(BIq?`Vs@=O%;aB<3pw<AiI94{ov!`jnkLyRNh~6#u!z!!;A#X{pdDxL6Rs<eJ>B{1$tau5Z5K*UtB~2Z-NwZh4NBmlMIM19}gNQ6YY5q{Wh5Vpf2IU`{he{V2r2?bz)cTAKC|PKU;E(<#YnLGwAoA1^jW(j%`3>9xC$5geqjwjqLXQl6Pn<iII_U)XbBq?sxG2$E&a?OVj}w$Ep`Lur7ZmO(JcH2SdP~_))bBAp+_J=tgcSTXD-$g6Z58*BJu<f*~_rSxTg_2#P#4%b6s}W;r5SVH8*ZZ3b{Lxfw}~1VLVL0)kLraFRezzKD@>5L>y)k^IoPTVfXjg{kO-C!H>n9$!F-Jl?_{M}u@FUfDs<FJGyg%>(XPy9WpJZo%0GRwH1%&@F(vMJhDLG8`0ygM1p9PW*^xsBCNZ$rfBbI4f>d66ce(i-^MO2}z5KDoOf@c2tK<ea=u798B2NPq=F+8K-+{O*^%C9R1PBDGon7Hpg*F<ucPQ6CE^yfMQVP6Nr3+Yu&JcHwur=q~Loa%*AOzy1S|I$hEOv7{A((`6euj^&SaNc#I|qJ`Rr4_tC4_5t~RvzG`BGoom=EjCP$7ER2mvu6A$kssZem2<ON_)^$~H)6kJ|v8ggox|+WDNo!qa6!s^rC=!*8-Y+O54rM>)yezXnKFt~q-ga<PW+b<I2IQ|Tz06QB`_a<eDa??TXSP-jPt`yAaq0Q};O2~Va1#o-;M#nB{y8)nD{tPk`K>oz+w}J4*W2vD1MPUOwtv(a=pT0SMW@uCt$;Q&@?vqCLO6V!%i8?r8*dEQxi=kq^TwQ$efzby-gwKlZRhokujR5Gn{saqzV`OOz{b~JEKUxB?cT{_2lp@5&OPQ-*OhbkSH3v^VsYvphd=tDP`mui@{L<da}%}m4}u3jVutMfspY>N6}hS>t}TE3w0`kO@WoX;085?0jOen|2YeYZx97uZ(51Km@bY1JwY2bAF#j2Tu8rTW5~lHJ($QPo9dung^P@!?$-AJ=j8U<y%)yHDkHZtj@!Rk22FIqCZ(s)P%HfN6v|Ck_pcQ>k`1P+XUS#m;G$#)e;Gcd5JHlz_FeNOWa(hCYf}8!Me&!mUE5^&wAM&oPoPS)q|ARVC$BB8Csk`H;<4fOj%s!ZWSid(FJUa>&UH#6dnBYt4d)yB~W^M*XggGxiKMwE=Zr<UR{8eyxF}Qi8e)`z*^9%KF7uYQ+7F0j=5C*Vz%4Alc3xtd%j<%b5uzWx*nEN>R_At)=*i0~cJveb)=W`}MrVYYFYcOtb^&~(oc=~DZ?Nu2456+?Am+a!O6`Y=~U4IfBorIp2pFZV5mQQ>HfMPtN{a-%*RdC`iZ&V!s0~>t#t|6AJrMVNesb}ov$LT@8fEmxOEdOw}_F#5t?kf%v)UH4W_g6lCiVLSOJdjpYX2HlJUUunfFnx6S<Sn@s=YRxj7w!YF`J^6h)a2Rv<%#;|w|MT<DNf+Q0=!>Zya?c4zJGIRZoYQzIy}MTiyt1++LoT33~qn4a^pvsQT_5YfEDZ=63*#c)|>sW5&X_P03N_$J6;=hq)osA&IFy+t{z!Ae0^!*C`>mv{k7@`x~ShhTt7Q2*7N-9`q4W87`j6nA&UiNjsu@L1sh(Qd;)_lAO9Y{`upL_>q##C`{65?UrKckfT97zp*Nn=2L-@5B$M-}YV)V-*C*<W^D7sgKu<vHfO$xtPmhI%>$waL%>qaYu?CiZ>RNE;B<}*#GYk^^?P2}SLp&`)n80U7RzCV$$Lp}md@KY%J$iTL<GU~pvYUJ7m{f>f<=KD9uz-c!;p4CD%j#yc2l#`umAW@u3^V3Td`2I(mM2g<|Ezv<zP|WbaPK^mS8)2&%HhKR37#{Min?E&@tV2C(%e1Rkd?#N@D^x*$;Bg^+czVmVT}*J1xC31;1*)cvm=O4KR!n8cw{#C<h%Nn!wk1zc9PGuF3lfXnwwggn4v|+hi~){4^ZLK{3$LswESQJfG?qe69&$KZyD=oMfm*3YYczHvg7xdu}VP%bC}?oQT4mu0ap$=CbxsNy@BNx&K_S{c#Ln_tkp8pQP!QFge5ag)lPm^oB9NhRA4c25jvO(jQ%Lz6Myqt!cA<<%!bYh-CKV4WAOBgt-sp~a%1`VC+yb4SEr|!pIoWmURYW@54^{u=t~^cu6_Ox@CN>`{tY0^qu}UbaQ{b2rk<*Q4*dT_?d(1LDUnB9PW!_VAky034%e>TA|S*sG_;0bseG0-n0x{#f|S4{yf9zC_X+O-axy+&O;sZV6sUnL1vR}g@jN&>vor^j_*MZ3P%~JZ<q~U16GXEp6=BdXzScQ9o(une0U6)qLrf0iBQi@1C|Uq(Sjh2>=Au)YC2|>>y^yvfI1nWCkZEESFsOqA00l-Rs&VxL%m8QzE2{8K>L6bUqTE019x}yS=NLyAM!0XYU-2e@>Hy@ApRab*U7T5GVYxJSa^=Elpn1WF83n{PPVh94_%1!;&yiyii1;j0!y4mn>4aq>^?;B*aa|n7pFIuC1IH!YtX;VU%rclg!RX0+BE0{Yv>&DSwAZFi0xkqczg?RDx_0VLF!?yRa2J&makTKW+SSYS-y>pvs~pJz#SWFOFRt=As*X27F0Fhzi6zL0)i8fRd2)LJ6iwvGPd}~wa1xl0=zI;0H!=WX&V%nkIE1W1Fr33vwUb{0<pPxvzXr~D<}OP~)C1;jZ{GA8(3srz>EP&NM#fDWQOrxx2XNT52}OcV-J~2`VhRA&tTuTXlnUHe+HaZ)V$tO(L6d~`oPfYA6Ie1zo@=*cD$N;g!^{s~EzGhgLq`7KSTOlD?w6K*Bcv~Ua^u#@)6@F7e;%LOG8g-YWOmG_h@ww{z!U771Tiu``dV=3r<YMhAcSR{LZa4yf_3Gde@w(0(-Jf;R&}`A01d8KD`>pP?Ir&RCXNFlLLabHRR}_dHa?%8Vl7i=Hav20_yX)T71%jkUzjw`rl8eu`Zmya?YqzGXTDY885Z`eUGNTFzRU4;1}^u{Acl<;{D@$tv{B}QD1}wf$7GX;T=$R{fW~I*+~irt6V6f!t{g{MdFc@%=8aoYV`cnhfulqale6Ga09`46U^;*ayt@hq>R&!bV9b66xP&@A;~Q-@w`pe}^L7Z44c|OIQTu!vRWrHUXe-ceGr&&X0)7r_l44Mtm4(d|B1gk^#5`JhJ2P2^3CKh+m=K9BgT%OqBAvBT<O_tc?NatkFD=|!diEUnDjKo(ZXu>Tonhize)bvgWGbMBFugxr`}}*}P8a}I6|w|i;Gh#R%LQF|Ns3u~&2|q6r`p`n`j<ih6GkK`W;0({dIcV9<qY?W3>cXj)_#JH4{l;Pq00t7LCMB9kB7jzaszZ1Rx4`@H<llN2VCrfLPy354=&GrymI~rKE6zv0x?dZGZKFw$yJ*?Pv<r9ZzVld$q#1U7)?cmhbTbfPMb0a6IRMFkMGelM(uU#>rD@Xks^<_j1rcyN+fHKG?UFR6B<$S4$&b?$#yPT+0JD`7_1RN8vhP?>HQmk2Z(_LNj9}%YFK_m3(tZz2Ie~REZQVhgJv_T#=-(W!4pA#uy{B){eU-xJq~F9z)!+u`i69AM4{(b0GGsTLK8A6LFC^<9p(4}^FUDSd4q{ykas_M#6ZBwgRVv^Lg7xLn7kXO_!Tb=;mzC&44q5YdCstFQpcEK!*}`4-&W2{ARnLk4p<s@i_jp(#xQ}|0UZDX15<$E%j*D$AaN4J#9p(j2=#f;y3Q}u?tQWRe4>75ftPUV8tkb$tjIm!>Mvcd-Ma}hN2}`TBjlztp9iNu2b>qcxO81Og}~gQHcUX=>uoSmFSEUYN+qEY*H!~4gH0OD&9P$5Fc9kG;#XkRE<e8n<O0wNPF&NJ1#%COg7EN|HRvAdN7bVrRgeBq_2>uHqc~>O&O8G_!8%0kI{ue5z)56~(<sEOwzgu)!w|nEEv_jd?+*(5_wUD8$OnbuSb5khtTj|y8-<G3*&Lb`iX#{|V{ZlxhodqCx8=P`ZZL0`9N1nq5b94qS-FAkBiMP^98{@*c>_X`|AbY=+Vli&V_3)VRB-KDa9VoU2u;`#Cy9?ecEBT8qeJ#VMy{o%mvau1t|fL5c+Wo$pJoRdijlcF>+i=twSp-mF#1z?`p9=FG2s*Jf^8VmU`2O;iG*g1DzvdEyvcH0nme)l{9$N33OB$VF!MiQW54zpsxo42<jn-mau*of?_KoVt$>y?`H*Ru1vf~WrKg_>vN?7^`3eItBqtv)-#%8qbav_KbwqI@d7cPQ?k3CubgUUrzZji>jo0VzSihCOX5MMG-TfGVsucb9-!e<;U%5D2yF6dNKJiYwz-wW?Og_}P)Y6Y9fhhvE;uJ|ofz8$Zs1jFS8dEWI*DE;+=>!`kaz>$g`k2C@mGh5)&na{PT|(>=;N|S3*s6Je++1+<JGE1yL+I_~?b_s541S?yKS0%u`vA-A!6FJC60Y1C+kfG{2Ot!#-TG<kgvKQ-xIvAy_a*0`>x`=9qks1+^z2G@eM)FAAQ?b&oIFq5=G3)Kufb+Bp;#L%pg=N~_yN(#x36`e^+X<7l(>(70F2_rnKnx3o+AZQDP4?%C^){H7rG~5>p!F_%6Nc6Q*IghkVyT&hth(U_Ht+@<J(Z)fg&e-$+)|;F|VN$jc6Zr)4Ml7Y2bxmwFJrCpyi+3vI7>>()=ATFN1}7x!P$EoQl`NLeb&y^t1Y%2g~<v2cMjvG2W+r<M;rpo>J7_AX|EZ@dE$&@uT{^Dg1*7k5>yn|LhiWcqzoTJv)EbzIFF5$v-BTo`vwgbhWl{krgpq{p{^v;$jDGjlet5{6j~L;C!gm&$EpStFN8BCK$`rBPfB`*AKF4ayBfKH#56@|2|^K4=2g0Ade=gM#3dVE(K;*g3uLWaeZ%4O+Z8mv*qX{+x2WnbRY!?ru+m+>f%Si#AP%fl&4b*f(S-N&Tou6&`ej3Pjiok#>d9W7e{KBuhlP~1fGK`<XQy+Nllyt6}tWnS!bjZFCRV%EC`SZdJq-!4)u>gyVYvi!Av{2P#yHi8}Qv-P+Xu7p61frJ$M6#peW5soE-^9dc1099wVnDC6YZ;i1EN{ralX19;$v~>()Wf=ujm!PpGXzO}xZmljY;z1rI-A-w<}ojxZ|8&f6)?BsQ!7SZL;wb4CrtS~}_&<oTB_Ln<E3sw!JP&o3Y@-2Z{iF(tBK1*_D$ffcX;1gt>VM~m~Y6y(xRKB0NpTibKN?D=5&EU+?J`3B2Pk$e0Jk|n#afY7mE%}nhPvI~&7FdxK#XGa;Ufnr!!6Cph|G(e}i{}hpib^2)_(3@;ou&x$5l1bNv38Q9v=SVQgg8o<4>i-4sYiSe'
FILES = json.loads(zlib.decompress(base64.b85decode(PAYLOAD)).decode('utf-8'))


def normalized(data):
    return data.decode('utf-8-sig').replace('\r\n', '\n').replace('\r', '\n')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def matches(data, text):
    if data is None or text is None:
        return data is None and text is None
    try:
        return normalized(data) == text
    except UnicodeError:
        return False


def safe_path(root, name):
    relative = Path(name)
    if relative.is_absolute() or '..' in relative.parts or name not in FILES:
        raise RuntimeError('Unsafe file path: ' + name)
    target = root / relative
    probe = target
    while probe != root:
        if probe.is_symlink():
            raise RuntimeError('Refusing symlink path: ' + str(probe))
        probe = probe.parent
    if target.exists() and not target.is_file():
        raise RuntimeError('Expected regular file: ' + str(target))
    return target


def content(path):
    return path.read_bytes() if path.exists() else None


def atomic_write(path, data, mode=0o644):
    if data is None:
        path.unlink(missing_ok=True)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix='.' + path.name + '.salt-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


@contextmanager
def locked(root):
    path = root / '.salt_once_patch.lock'
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        raise RuntimeError('Another installer is running, or a previous run crashed. Check before manually removing: ' + str(path))
    try:
        os.close(fd)
        yield
    finally:
        path.unlink(missing_ok=True)


def inspect(root):
    states, originals = {}, {}
    for name, item in FILES.items():
        path = safe_path(root, name)
        data = content(path)
        originals[name] = data
        if matches(data, item['after']):
            states[name] = 'installed'
        elif matches(data, item['before']):
            states[name] = 'ready'
        else:
            states[name] = 'CONFLICT'
    return states, originals


def transaction(root, changes, modes):
    current = {name: content(safe_path(root, name)) for name in changes}
    current_modes = {name: stat.S_IMODE(safe_path(root, name).stat().st_mode) if current[name] is not None else 0o644 for name in changes}
    touched = []
    try:
        for name, data in changes.items():
            touched.append(name)
            atomic_write(safe_path(root, name), data, modes.get(name, 0o644))
    except BaseException as original_error:
        failures = []
        for name in reversed(touched):
            try:
                atomic_write(safe_path(root, name), current[name], current_modes[name])
            except BaseException as error:
                failures.append(name + ': ' + str(error))
        if failures:
            raise RuntimeError('Write failed; automatic rollback also failed. Use the backup. ' + '; '.join(failures)) from original_error
        raise RuntimeError('Write failed; all touched files were rolled back: ' + str(original_error)) from original_error


def backup_root(root):
    return root.parent / (root.name + '_salt_once_navigation_v2_backups')


def apply(root, check=False):
    states, originals = inspect(root)
    for name, state in states.items():
        print('  {:10s} {}'.format(state, name))
    if 'CONFLICT' in states.values():
        raise RuntimeError('Version conflict. No files changed. Expected baseline ' + BASE_COMMIT + '; do not overwrite newer work.')
    if all(state == 'installed' for state in states.values()):
        print('Already installed; no new backup or changes.')
        return None
    if any(state == 'installed' for state in states.values()):
        raise RuntimeError('Partial installation detected. Restore its backup before applying; no files changed.')
    if check:
        print('Preflight passed. No files changed.')
        return None
    folder = backup_root(root) / (datetime.now().strftime('%Y%m%d_%H%M%S') + '_' + uuid.uuid4().hex[:8])
    if folder.parent.is_symlink():
        raise RuntimeError('Backup parent must not be a symlink.')
    (folder / 'files').mkdir(parents=True, exist_ok=False)
    manifest = {'version': 1, 'project': str(root), 'baseline': BASE_COMMIT, 'files': {}}
    modes = {}
    for index, (name, data) in enumerate(originals.items()):
        path = safe_path(root, name)
        mode = stat.S_IMODE(path.stat().st_mode) if data is not None else 0o644
        modes[name] = mode
        entry = {'existed': data is not None, 'mode': mode, 'after_sha256': digest(FILES[name]['after'].encode('utf-8'))}
        if data is not None:
            entry['backup'] = 'files/{:03d}.bin'.format(index)
            entry['before_sha256'] = digest(data)
            (folder / entry['backup']).write_bytes(data)
        manifest['files'][name] = entry
    (folder / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding='utf-8')
    # Recheck everything after the backup, before the first write.
    if any(content(safe_path(root, name)) != data for name, data in originals.items()):
        raise RuntimeError('Files changed during backup; no patch writes performed.')
    transaction(root, {name: item['after'].encode('utf-8') for name, item in FILES.items()}, modes)
    print('Installed. Backup: ' + str(folder))
    print('Offline tests: node --test test/saltOnce.test.js test/saltOnceTransport.test.js test/saltNavigation.test.js')
    print('Build: pnpm run build')
    print('UI: 批量日常 -> 盐场参与一次. Real-account testing requires your confirmation.')
    return folder


def restore(root, folder_arg):
    if folder_arg == 'latest':
        parent = backup_root(root)
        candidates = sorted(parent.glob('*/manifest.json'), reverse=True) if parent.exists() else []
        folder = next((p.parent for p in candidates if json.loads(p.read_text(encoding='utf-8')).get('project') == str(root)), None)
        if folder is None:
            raise RuntimeError('No matching backup found.')
    else:
        folder = Path(folder_arg).expanduser().resolve()
    manifest = json.loads((folder / 'manifest.json').read_text(encoding='utf-8'))
    if manifest.get('version') != 1 or manifest.get('project') != str(root) or set(manifest.get('files', {})) != set(FILES):
        raise RuntimeError('Backup manifest does not match this project/patch.')
    changes, modes = {}, {}
    for name, entry in manifest['files'].items():
        path = safe_path(root, name)
        if entry['existed']:
            expected_backup = 'files/{:03d}.bin'.format(list(FILES).index(name))
            if entry.get('backup') != expected_backup:
                raise RuntimeError('Invalid backup entry: ' + name)
            backup_path = folder / expected_backup
            if backup_path.is_symlink():
                raise RuntimeError('Refusing symlink backup.')
            data = backup_path.read_bytes()
            if digest(data) != entry.get('before_sha256') or not matches(data, FILES[name]['before']):
                raise RuntimeError('Backup checksum/content mismatch: ' + name)
        else:
            data = None
            if FILES[name]['before'] is not None:
                raise RuntimeError('Backup is missing an existing file: ' + name)
        current = content(path)
        if current != data and not matches(current, FILES[name]['after']):
            raise RuntimeError('File edited after installation; restore refused without overwriting: ' + name)
        changes[name] = data
        modes[name] = entry['mode']
    transaction(root, changes, modes)
    print('Restored original bytes and removed patch-created files. Backup retained: ' + str(folder))
    print('Browser participation records are retained to prevent accidental duplicate attacks.')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project', help='Path to the existing project root')
    group = parser.add_mutually_exclusive_group()
    group.add_argument('--check', action='store_true', help='Preflight only')
    group.add_argument('--restore', nargs='?', const='latest', help='Restore latest backup or a specified backup folder')
    group.add_argument('--extract', help='Extract patched files into a new empty folder for review')
    args = parser.parse_args(argv)
    if args.extract:
        dest = Path(args.extract).expanduser().resolve()
        if dest.exists() and any(dest.iterdir()):
            raise RuntimeError('Extract destination must be empty.')
        for name, item in FILES.items():
            atomic_write(safe_path(dest, name), item['after'].encode('utf-8'))
        print('Extracted patched files: ' + str(dest))
        return 0
    candidates = [Path(args.project)] if args.project else [Path.cwd(), Path(__file__).resolve().parent]
    root = next((p.expanduser().resolve() for p in candidates if (p.expanduser() / 'package.json').is_file()
        and (p.expanduser() / 'src/views/BatchDailyTasks.vue').is_file()), None)
    if root is None:
        raise RuntimeError('Project not found. Use --project "path/to/xyzw_web_helper_custom".')
    with locked(root):
        if args.restore:
            restore(root, args.restore)
        else:
            apply(root, args.check)
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (RuntimeError, OSError, ValueError) as error:
        print('ERROR: ' + str(error), file=sys.stderr)
        raise SystemExit(1)
