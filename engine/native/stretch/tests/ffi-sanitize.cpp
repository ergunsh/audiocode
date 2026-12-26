#include <vector>
#include <cassert>
#include <cmath>
extern "C" int audiocode_stretch_finite(const float *const *,int,float *const *,int,int,int,bool) noexcept;
int main(){
 for(int rate:{8000,44100,48000,96000,192000})for(int channels:{1,2})for(int n:{1,3,37,1000,8192})for(int m:{1,3,37,999,12288})for(bool preview:{false,true}){
  std::vector<std::vector<float>> in(channels,std::vector<float>(n));
  std::vector<std::vector<float>> out(channels,std::vector<float>(m));
  std::vector<const float*>ip(channels);std::vector<float*>op(channels);
  for(int c=0;c<channels;c++){in[c][0]=.5/(c+1);ip[c]=in[c].data();op[c]=out[c].data();}
  assert(audiocode_stretch_finite(ip.data(),n,op.data(),m,channels,rate,preview)==0);
  for(auto &c:out)for(float v:c)assert(std::isfinite(v));
 }
}
