import type { PetStatus } from '../status';

  status: PetStatus;
  reduceMotion: boolean;
  followMouse: boolean;
  followRange: number;
  showHitArea: boolean;
  size: number;
}

  }
}

  useEffect(() => {

  const targetRef = useRef<PetDragTarget | null>(null);
  targetRef.current = {
    },
    edgeMargin: 0,
  };

  useEffect(() => {
    const bridge = pointer.current;
      const rect = canvasRef.current?.getBoundingClientRect();
    };
    bridge.hitPet = hit;
    bridge.resetPassthrough();
    return () => {
      if (bridge.hitPet === hit) bridge.hitPet = null;
    };
  }, [pointer]);

  useEffect(() => {
    });
    };

  return (
    </div>
  );
}
