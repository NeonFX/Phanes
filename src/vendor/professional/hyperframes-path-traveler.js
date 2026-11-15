/* Adapted from HyperFrames offset-path-traveler, Apache-2.0, HeyGen.
 * Upstream e426ce4eb44517db3f65105f1e05cb7b762cd950. Geometry retained;
 * GSAP pose setter replaced with DOM transform; explicit arguments added. */
window.__creativePathTraveler = function(guide, route, traveler, progress) {
const totalLength = guide.getTotalLength(), VIEWBOX_WIDTH = 1000, VIEWBOX_HEIGHT = 500;
const travel = { progress };
            function renderTraveler() {
              var distance = Math.max(0, Math.min(1, travel.progress)) * totalLength;
              var tangentStep = Math.max(0.5, totalLength * 0.002);
              var before = guide.getPointAtLength(Math.max(0, distance - tangentStep));
              var after = guide.getPointAtLength(Math.min(totalLength, distance + tangentStep));
              var scaleX = route.clientWidth / VIEWBOX_WIDTH;
              var scaleY = route.clientHeight / VIEWBOX_HEIGHT;
              var point = guide.getPointAtLength(distance);
              var rotation =
                (Math.atan2((after.y - before.y) * scaleY, (after.x - before.x) * scaleX) * 180) /
                Math.PI;

              traveler.style.transform = 'translate(' + (point.x * scaleX) + 'px,' + (point.y * scaleY) + 'px) translate(-50%,-50%) rotate(' + rotation + 'deg)';
            }


renderTraveler();
};
